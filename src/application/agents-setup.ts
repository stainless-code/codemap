import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

import { resolveCodemapCliInvocation } from "../codemap-invocation";
import { readUtf8Strict } from "../jsonc";
import {
  canonicalFsPath,
  isWithinProjectRoot,
  pathTraversesSymlinkOutsideRoot,
} from "../path-containment";
import { resolveTemplatesDir } from "../templates-path";
import { CODEMAP_VERSION } from "../version";
import { hashPart, mcpEntryPart, sectionPart, wholeFile } from "./agents-parts";
import type { Created, McpEntry, Part } from "./agents-parts";
import { AGENT_TOOLS, SHARED_SKILLS } from "./agents-tools";
import type { AgentTool } from "./agents-tools";

const SKILL_FILE = "SKILL.md";
const RECEIPT_FILE = ".codemap-managed";
const POINTER_LINE =
  "To find where code is defined, who uses it or what a change touches, run `codemap skill` and use the topic that fits.";

interface Receipt {
  tool: "codemap";
  version: string;
  wrote: Record<string, { sha256: string; created?: Created }>;
}

export type AgentFileState =
  | "wrote"
  | "updated"
  | "up to date"
  | "out of date"
  | "changed"
  | "missing"
  | "old way"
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
  if (dir !== undefined) return [{ skills: dir, boundary: dir, tools: [] }];
  const places = new Map<string, Place>();
  for (const tool of AGENT_TOOLS) {
    const skills = join(root, tool.skills);
    const real = canonicalFsPath(skills);
    const place = places.get(real) ?? { skills, boundary: root, tools: [] };
    place.tools.push(tool);
    places.set(real, place);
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

function readIfThere(file: string): string | undefined {
  return existsSync(file) ? readUtf8Strict(file) : undefined;
}

const LEADS_OUT = "a link on the way leads out of the project";

function leadsOut({ boundary }: Place, file: string): boolean {
  return pathTraversesSymlinkOutsideRoot(boundary, file);
}

function receiptOf({ skills }: Place): string {
  return join(skills, "codemap", RECEIPT_FILE);
}

function parseReceipt(text: string): Receipt | undefined {
  try {
    const receipt = JSON.parse(text) as Partial<Receipt> | null;
    const isReceipt =
      typeof receipt?.wrote === "object" && receipt.wrote !== null;
    return isReceipt ? (receipt as Receipt) : undefined;
  } catch {
    return undefined;
  }
}

function readReceipt(place: Place): Receipt | undefined {
  const file = receiptOf(place);
  const text = leadsOut(place, file) ? undefined : readIfThere(file);
  if (text === undefined) return undefined;
  const receipt = parseReceipt(text);
  if (receipt !== undefined) return receipt;
  throw new Error(
    `codemap: ${file} can't be read. Delete that folder and run \`codemap agents install\` again.`,
  );
}

function writeReceipt(place: Place, wrote: Receipt["wrote"]): void {
  const file = receiptOf(place);
  const receipt: Receipt = { tool: "codemap", version: CODEMAP_VERSION, wrote };
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(receipt, null, 2)}\n`);
}

export function removeEmptyFolders(boundary: string, file: string): void {
  let folder = dirname(file);
  while (
    folder !== boundary &&
    isWithinProjectRoot(boundary, folder) &&
    lstatSync(folder).isDirectory() &&
    readdirSync(folder).length === 0
  ) {
    rmdirSync(folder);
    folder = dirname(folder);
  }
}

export function writeRest(
  boundary: string,
  file: string,
  rest: string | undefined,
): void {
  if (rest !== undefined) {
    writeFileSync(file, rest);
    return;
  }
  rmSync(file);
  removeEmptyFolders(boundary, file);
}

type PartState =
  | "absent"
  | "missing"
  | "up to date"
  | "out of date"
  | "changed"
  | "foreign";

function stateOf(
  part: Part,
  wrote: Receipt["wrote"][string] | undefined,
): PartState {
  const text = readIfThere(part.file);
  const found = text === undefined ? undefined : part.find(text);
  if (found === undefined) return wrote === undefined ? "absent" : "missing";
  const hash = hashPart(found);
  if (hash === hashPart(part.wanted)) return "up to date";
  if (wrote === undefined) return "foreign";
  return hash === wrote.sha256 ? "out of date" : "changed";
}

export function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function installPart(
  place: Place,
  part: NamedPart,
  wrote: Receipt["wrote"],
  path: string,
): AgentFile {
  if (leadsOut(place, receiptOf(place)) || leadsOut(place, part.file)) {
    return { state: "kept", path, note: LEADS_OUT };
  }
  const before = wrote[part.name];
  const state = stateOf(part, before);
  if (state === "up to date") return { state, path };
  if (state === "changed") {
    const note = `it was changed since Codemap wrote it. To get a new one, delete ${part.name === SKILL_FILE ? "it" : "Codemap's part of it"} and run this again`;
    return { state: "kept", path, note };
  }
  if (state === "foreign") {
    return {
      state: "kept",
      path,
      note: "there is one without a receipt from Codemap",
    };
  }
  const { text, created } = part.put(readIfThere(part.file));
  const keep = state === "out of date" ? before?.created : created;
  wrote[part.name] = {
    sha256: hashPart(part.wanted),
    ...(keep === undefined ? {} : { created: keep }),
  };
  writeReceipt(place, wrote);
  mkdirSync(dirname(part.file), { recursive: true });
  writeFileSync(part.file, text);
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
  for (const place of placesIn(root, dir)) {
    const isShared = place.tools.some((tool) => tool.skills === SHARED_SKILLS);
    const chosen = place.tools.filter((tool) => tools.includes(tool));
    const isAsked = dir !== undefined || (includeShared && isShared);
    if (!isAsked && chosen.length === 0) continue;
    const wrote = readReceipt(place)?.wrote ?? {};
    for (const part of partsOf({ ...place, tools: chosen }, root, entryFor)) {
      const path = displayPath(root, part.file);
      if (files.some((file) => file.path === path)) continue;
      try {
        files.push(installPart(place, part, wrote, path));
      } catch (error) {
        files.push({ state: "kept", path, note: reasonOf(error) });
      }
    }
  }
  return files;
}

interface Installed {
  place: Place;
  receipt: Receipt;
  parts: NamedPart[];
}

async function installedIn(root: string, dir?: string): Promise<Installed[]> {
  const entryFor = await mcpEntries(root);
  return placesIn(root, dir).flatMap((place) => {
    const receipt = readReceipt(place);
    if (receipt === undefined) return [];
    return [{ place, receipt, parts: partsOf(place, root, entryFor) }];
  });
}

function forEachWritten(
  { place, receipt, parts }: Installed,
  root: string,
  visit: (part: NamedPart, path: string) => AgentFile[],
): AgentFile[] {
  return Object.keys(receipt.wrote).flatMap((name) => {
    const part = parts.find((candidate) => candidate.name === name);
    if (part === undefined) {
      const note = `this version of Codemap doesn't know it. ${CODEMAP_VERSION} runs, ${receipt.version} wrote it`;
      return [{ state: "kept", path: name, note }];
    }
    const path = displayPath(root, part.file);
    if (leadsOut(place, part.file)) {
      return [{ state: "kept", path, note: LEADS_OUT }];
    }
    try {
      return visit(part, path);
    } catch (error) {
      return [{ state: "kept", path, note: reasonOf(error) }];
    }
  });
}

function noteOf(state: PartState, { command }: NamedPart): string | undefined {
  if (state === "up to date") return undefined;
  if (state === "changed") return "by hand, since Codemap wrote it";
  return `write it again with \`${command}\``;
}

export async function agentsStatus(
  root: string,
  dir?: string,
): Promise<AgentFile[]> {
  const installed = await installedIn(root, dir);
  return installed.flatMap((entry) =>
    forEachWritten(entry, root, (part, path) => {
      const state = stateOf(part, entry.receipt.wrote[part.name]);
      return [
        { state: state as AgentFileState, path, note: noteOf(state, part) },
      ];
    }),
  );
}

export async function uninstallAgents(
  root: string,
  dir?: string,
): Promise<AgentFile[]> {
  const installed = await installedIn(root, dir);
  return installed.flatMap((entry) => {
    const { place, receipt } = entry;
    const { wrote } = receipt;
    const files = forEachWritten(entry, root, (part, path) => {
      const state = stateOf(part, wrote[part.name]);
      if (state === "changed") {
        const note = "it was changed since Codemap wrote it";
        return [{ state: "kept", path, note }];
      }
      const { created } = wrote[part.name]!;
      delete wrote[part.name];
      if (state === "missing") return [];
      const rest = part.cut(readUtf8Strict(part.file), created);
      writeRest(place.boundary, part.file, rest);
      return [{ state: "removed", path }];
    });
    if (Object.keys(wrote).length > 0) writeReceipt(place, wrote);
    else writeRest(place.boundary, receiptOf(place), undefined);
    return files;
  });
}
