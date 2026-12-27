import { existsSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

import { resolveCodemapCliInvocation } from "../codemap-invocation";
import { readUtf8Strict } from "../jsonc";
import {
  canonicalFsPath,
  isWithinProjectRoot,
  pathTraversesSymlinkOutsideRoot,
} from "../path-containment";
import { resolveTemplatesDir } from "../templates-path";
import { CODEMAP_VERSION } from "../version";
import { readIfThere, reasonOf } from "./agents-files";
import { isOldTemplate } from "./agents-old-setup";
import { hashPart, mcpEntryPart, sectionPart, wholeFile } from "./agents-parts";
import type { McpEntry, Part } from "./agents-parts";
import { Receipt } from "./agents-receipt";
import type { Written } from "./agents-receipt";
import { AGENT_TOOLS, SHARED_SKILLS } from "./agents-tools";
import type { AgentTool } from "./agents-tools";

const SKILL_FILE = "SKILL.md";
const POINTER_LINE =
  "To find where code is defined, who uses it or what a change touches, run `codemap skill` and use the topic that fits.";

export type AgentFileState =
  | "wrote"
  | "updated"
  | "up to date"
  | "out of date"
  | "changed"
  | "missing"
  | "old way"
  | "no receipt"
  | "removed"
  | "kept";

export interface AgentFile {
  state: AgentFileState;
  path: string;
  note?: string;
}

interface Place {
  skills: string;
  boundary: string;
  receipt: Receipt;
  tools: AgentTool[];
}

type McpEntryFor = (tool: AgentTool) => McpEntry;

export interface McpSnippet {
  file: string;
  text: string;
}

export async function mcpEntries(root: string): Promise<McpEntryFor> {
  const found = await resolveCodemapCliInvocation({ projectRoot: root });
  const isJsProject =
    found.versionSource !== "latest" || existsSync(join(root, "package.json"));
  const { command, args } = isJsProject
    ? found
    : { command: "codemap", args: [] };
  return ({ mcp }) => ({
    ...(mcp?.type === undefined ? {} : { type: mcp.type }),
    command,
    args: [
      ...args,
      "mcp",
      ...(mcp?.passRoot ? ["--root", "${workspaceFolder}"] : []),
    ],
  });
}

export function mcpSnippets(
  tools: readonly AgentTool[],
  entryFor: McpEntryFor,
): McpSnippet[] {
  const byFile = new Map<string, string>();
  for (const tool of tools) {
    if (tool.mcp === undefined) continue;
    const entry = entryFor(tool);
    byFile.set(
      tool.mcp.file,
      tool.mcp.format === "json"
        ? JSON.stringify({ mcpServers: { codemap: entry } }, null, 2)
        : `[mcp_servers.codemap]\ncommand = ${JSON.stringify(entry.command)}\nargs = ${JSON.stringify(entry.args)}`,
    );
  }
  return [...byFile].map(([file, text]) => ({ file, text }));
}

export function detectAgentTools(root: string): AgentTool[] {
  return AGENT_TOOLS.filter(({ detect }) =>
    detect.some((path) => existsSync(join(root, path))),
  );
}

function placesIn(root: string, dir?: string): Place[] {
  if (dir !== undefined) {
    const receipt = new Receipt(dir, dir);
    return [{ skills: dir, boundary: dir, receipt, tools: [] }];
  }
  const places = new Map<string, Place>();
  for (const tool of AGENT_TOOLS) {
    const skills = join(root, tool.skills);
    const real = canonicalFsPath(skills);
    const place = places.get(real);
    if (place !== undefined) {
      place.tools.push(tool);
      continue;
    }
    const receipt = new Receipt(skills, root);
    places.set(real, { skills, boundary: root, receipt, tools: [tool] });
  }
  return [...places.values()];
}

interface NamedPart extends Part {
  name: string;
  command: string;
}

function partsOf(
  { skills, tools }: Place,
  root: string,
  entryFor: McpEntryFor | undefined,
): NamedPart[] {
  const starter = readFileSync(
    join(resolveTemplatesDir(), "starter-skill.md"),
    "utf8",
  );
  const install = "codemap agents install";
  const reader = tools.find((tool) => tool.skills !== SHARED_SKILLS);
  const parts: NamedPart[] = [
    {
      ...wholeFile(join(skills, "codemap", SKILL_FILE), starter),
      name: SKILL_FILE,
      command:
        tools.length === 0
          ? `${install} --dir ${skills}`
          : install + (reader === undefined ? "" : ` --agent ${reader.id}`),
    },
  ];
  for (const tool of tools) {
    const command = `${install} --agent ${tool.id}`;
    if (tool.pointer !== undefined) {
      const part = sectionPart(join(root, tool.pointer), POINTER_LINE);
      parts.push({ ...part, name: tool.pointer, command });
    }
    if (entryFor !== undefined && tool.mcp?.format === "json") {
      const part = mcpEntryPart(join(root, tool.mcp.file), entryFor(tool));
      parts.push({
        ...part,
        name: tool.mcp.file,
        command: `${command} --mcp`,
      });
    }
  }
  return parts;
}

export function displayPath(root: string, file: string): string {
  return isWithinProjectRoot(resolve(root), file)
    ? relative(root, file).split(sep).join("/")
    : file;
}

const LEADS_OUT = "a link on the way leads out of the project";

function leadsOut({ boundary }: Place, file: string): boolean {
  return pathTraversesSymlinkOutsideRoot(boundary, file);
}

type PartState =
  | "absent"
  | "missing"
  | "up to date"
  | "out of date"
  | "changed"
  | "foreign";

function stateOf(part: Part, wrote: Written | undefined): PartState {
  const text = readIfThere(part.file);
  const found = text === undefined ? undefined : part.find(text);
  if (found === undefined) return wrote === undefined ? "absent" : "missing";
  const hash = hashPart(found);
  if (hash === hashPart(part.wanted)) return "up to date";
  if (wrote === undefined) return "foreign";
  return hash === wrote.sha256 ? "out of date" : "changed";
}

function receiptFor(
  places: readonly Place[],
  place: Place,
  { name }: NamedPart,
): Receipt {
  if (name === SKILL_FILE) return place.receipt;
  const holder = places.find(({ receipt }) => receipt.written(name));
  return (holder ?? place).receipt;
}

function recordAgain(
  part: NamedPart,
  receipt: Receipt,
  before: Written | undefined,
): void {
  const fresh = part.put(undefined);
  const text = readUtf8Strict(part.file);
  const isAlone = hashPart(text) === hashPart(fresh.text);
  const created = before ? before.created : isAlone ? fresh.created : undefined;
  receipt.record(part.name, {
    sha256: hashPart(part.wanted),
    ...(created === undefined ? {} : { created }),
  });
}

function installPart(
  place: Place,
  receipt: Receipt,
  part: NamedPart,
  path: string,
): AgentFile {
  if (receipt.leadsOut || leadsOut(place, part.file)) {
    return { state: "kept", path, note: LEADS_OUT };
  }
  const before = receipt.written(part.name);
  const state = stateOf(part, before);
  if (state === "changed") {
    const note = `it was changed since Codemap wrote it. To get a new one, delete ${part.name === SKILL_FILE ? "it" : "Codemap's part of it"} and run this again`;
    return { state: "kept", path, note };
  }
  if (state === "foreign") {
    const note = "there is one without a receipt from Codemap";
    return { state: "kept", path, note };
  }
  const sha256 = hashPart(part.wanted);
  if (state === "up to date") {
    if (before?.sha256 === sha256) return { state, path };
    recordAgain(part, receipt, before);
    const note = "its receipt was missing and is written again";
    return { state, path, note: before ? undefined : note };
  }
  const { text, created } = part.put(readIfThere(part.file));
  const keep = state === "out of date" ? before?.created : created;
  receipt.record(
    part.name,
    { sha256, ...(keep === undefined ? {} : { created: keep }) },
    { file: part.file, content: text },
  );
  return { state: state === "out of date" ? "updated" : "wrote", path };
}

export interface InstallOptions {
  root: string;
  tools: readonly AgentTool[];
  includeShared: boolean;
  dir?: string;
  entryFor?: McpEntryFor;
}

export function installAgents(options: InstallOptions): AgentFile[] {
  const { root, tools, includeShared, dir, entryFor } = options;
  const files: AgentFile[] = [];
  const places = placesIn(root, dir);
  for (const place of places) {
    const isShared = place.tools.some((tool) => tool.skills === SHARED_SKILLS);
    const chosen = place.tools.filter((tool) => tools.includes(tool));
    const isAsked = dir !== undefined || (includeShared && isShared);
    if (!isAsked && chosen.length === 0) continue;
    for (const part of partsOf({ ...place, tools: chosen }, root, entryFor)) {
      const path = displayPath(root, part.file);
      if (files.some((file) => file.path === path)) continue;
      try {
        const receipt = receiptFor(places, place, part);
        files.push(installPart(place, receipt, part, path));
      } catch (error) {
        files.push({ state: "kept", path, note: reasonOf(error) });
      }
    }
  }
  return files;
}

interface Installed {
  place: Place;
  parts: NamedPart[];
}

async function lookIn(root: string, dir?: string): Promise<Installed[]> {
  const entryFor = await mcpEntries(root);
  const places = placesIn(root, dir);
  return places.map((place) => ({
    place,
    parts: partsOf(place, root, entryFor),
  }));
}

function forEachWritten(
  { place, parts }: Installed,
  root: string,
  visit: (part: NamedPart, written: Written, path: string) => AgentFile[],
): AgentFile[] {
  const { receipt } = place;
  return receipt.names.flatMap((name) => {
    const part = parts.find((candidate) => candidate.name === name);
    const written = receipt.written(name);
    if (part === undefined || written === undefined) {
      const note = `this version of Codemap doesn't know it. ${CODEMAP_VERSION} runs, ${receipt.version} wrote it`;
      return [{ state: "kept", path: name, note }];
    }
    const path = displayPath(root, part.file);
    if (leadsOut(place, part.file)) {
      return [{ state: "kept", path, note: LEADS_OUT }];
    }
    try {
      return visit(part, written, path);
    } catch (error) {
      return [{ state: "kept", path, note: reasonOf(error) }];
    }
  });
}

function whyUnrecorded(place: Place, part: NamedPart): string | undefined {
  if (place.receipt.leadsOut || leadsOut(place, part.file)) return undefined;
  try {
    const state = stateOf(part, undefined);
    if (state === "up to date") {
      return `it has no receipt. \`${part.command}\` writes one`;
    }
    const isOurPlace = part.name === SKILL_FILE && state === "foreign";
    if (!isOurPlace || isOldTemplate(readUtf8Strict(part.file))) {
      return undefined;
    }
    return `it has no receipt and isn't the text of this version. If it isn't yours, delete it and run \`${part.command}\``;
  } catch {
    return undefined;
  }
}

function unrecorded(
  installed: readonly Installed[],
  root: string,
  state: "no receipt" | "kept",
): AgentFile[] {
  const places = installed.map(({ place }) => place);
  const files = new Map<string, AgentFile>();
  for (const { place, parts } of installed) {
    for (const part of parts) {
      const path = displayPath(root, part.file);
      if (receiptFor(places, place, part).written(part.name)) continue;
      const note = files.has(path) ? undefined : whyUnrecorded(place, part);
      if (note !== undefined) files.set(path, { state, path, note });
    }
  }
  return [...files.values()];
}

function noteOf(state: PartState, { command }: NamedPart): string | undefined {
  if (state === "up to date") return undefined;
  if (state === "changed") return "by hand, since Codemap wrote it";
  return `write it again with \`${command}\``;
}

export interface AgentsStatus {
  files: AgentFile[];
  versions: string[];
}

export async function agentsStatus(
  root: string,
  dir?: string,
): Promise<AgentsStatus> {
  const installed = await lookIn(root, dir);
  const files = installed.flatMap((entry) =>
    forEachWritten(entry, root, (part, written, path) => {
      const state = stateOf(part, written);
      return [
        { state: state as AgentFileState, path, note: noteOf(state, part) },
      ];
    }),
  );
  const versions = installed.flatMap(
    ({ place }) => place.receipt.version ?? [],
  );
  return {
    files: [...files, ...unrecorded(installed, root, "no receipt")],
    versions: [...new Set(versions)],
  };
}

export async function uninstallAgents(
  root: string,
  dir?: string,
): Promise<AgentFile[]> {
  const installed = await lookIn(root, dir);
  const withoutReceipt = unrecorded(installed, root, "kept");
  const files = installed.flatMap((entry) =>
    forEachWritten(entry, root, (part, written, path) => {
      const { receipt } = entry.place;
      const state = stateOf(part, written);
      if (state === "changed") {
        const note = "it was changed since Codemap wrote it";
        return [{ state: "kept", path, note }];
      }
      if (state === "missing") {
        receipt.forget(part.name);
        return [];
      }
      const content = part.cut(readUtf8Strict(part.file), written.created);
      receipt.forget(part.name, { file: part.file, content });
      return [{ state: "removed", path }];
    }),
  );
  return [...files, ...withoutReceipt];
}
