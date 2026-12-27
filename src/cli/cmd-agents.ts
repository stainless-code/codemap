import { resolve } from "node:path";
import { parseArgs } from "node:util";

import { reasonOf } from "../application/agents-files";
import {
  findOldSetup,
  findOldUserWideFile,
} from "../application/agents-old-setup";
import type { OldFile } from "../application/agents-old-setup";
import {
  agentsStatus,
  detectAgentTools,
  installAgents,
  mcpEntries,
  mcpSnippets,
  uninstallAgents,
} from "../application/agents-setup";
import type { AgentFile, McpSnippet } from "../application/agents-setup";
import { AGENT_TOOLS, SHARED_SKILLS } from "../application/agents-tools";
import type { AgentTool } from "../application/agents-tools";

class UsageError extends Error {}

function printHelp(): void {
  const rows = AGENT_TOOLS.map(({ id, skills, pointer, mcp }) => {
    const mcpFile = mcp === undefined ? "" : `, MCP: ${mcp.file}`;
    const also = pointer === undefined ? "" : ` and a line in ${pointer}`;
    const shown = mcp?.format === "toml" ? " (shown, not written)" : "";
    return `  ${id.padEnd(12)} ${skills}${also}${mcpFile}${shown}`;
  });
  console.log(`Usage: codemap agents install [--detect] [--agent <ids>] [--mcp [--print]]
       codemap agents install --dir <folder>
       codemap agents status [--dir <folder>]
       codemap agents uninstall [--dir <folder>]

Tells coding agents about Codemap with one small skill. It says when to use
Codemap and to run \`codemap skill\`, which prints the text of your version.

install    Writes the skill to ${SHARED_SKILLS}, which most tools read.
  --detect       Also for each tool that is set up in this project.
  --agent <ids>  Only for these tools, separated by commas or repeated.
  --dir <folder> Only into this skills folder. Use it for other tools, and for
                 the skills folder of your user account.
  --mcp          Also the MCP server, for the tools of --detect or --agent.
  --print        With --mcp: show the MCP entries and write nothing.

status     Shows each file, whether it is up to date or changed by hand, and
           which version of Codemap wrote last.
           Exits 1 unless everything is there and up to date.

uninstall  Removes what install wrote, and what the old \`agents init\` wrote.
           A file you changed stays and is named, and the exit code is 1.

Tools:
${rows.join("\n")}

Files that Codemap didn't write are never touched, and nothing asks questions.`);
}

function parseAgentIds(values: readonly string[]): AgentTool[] {
  return values
    .flatMap((value) => value.split(","))
    .map((part) => {
      const tool = AGENT_TOOLS.find(({ id }) => id === part.trim());
      if (tool !== undefined) return tool;
      const ids = AGENT_TOOLS.map(({ id }) => id).join(", ");
      throw new UsageError(
        `unknown agent "${part.trim()}". Known: ${ids}. For another tool, name its skills folder with --dir.`,
      );
    });
}

function parseDir(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (value === "" || value.startsWith("~")) {
    throw new UsageError(
      `--dir needs the path of a skills folder. Got "${value}", which your shell didn't fill in.`,
    );
  }
  return resolve(value);
}

function printFiles(files: readonly AgentFile[]): void {
  for (const { state, path, note } of files) {
    const why = note === undefined ? "" : `: ${note}`;
    console.log(`  ${state.padEnd(11)}  ${path}${why}`);
  }
}

function printSnippets(snippets: readonly McpSnippet[]): void {
  for (const { file, text } of snippets) console.log(`\n${file}\n\n${text}`);
}

function removable(old: readonly OldFile[]): OldFile[] {
  return old.filter(({ remove }) => remove !== undefined);
}

interface InstallFlags {
  named: AgentTool[];
  detect: boolean;
  mcp: boolean;
  print: boolean;
  dir?: string;
}

function parseInstallFlags(args: string[]): InstallFlags {
  const { values } = parseArgs({
    args,
    options: {
      agent: { type: "string", multiple: true },
      detect: { type: "boolean" },
      dir: { type: "string" },
      mcp: { type: "boolean" },
      print: { type: "boolean" },
    },
  });
  const { mcp = false, print = false, detect = false } = values;
  const dir = parseDir(values.dir);
  const named = parseAgentIds(values.agent ?? []);
  if (dir !== undefined && (detect || mcp || named.length > 0)) {
    throw new UsageError(
      "--dir goes alone, without --detect, --agent or --mcp.",
    );
  }
  if (print && !mcp) throw new UsageError("--print goes with --mcp.");
  if (mcp && !detect && named.length === 0) {
    throw new UsageError(
      "--mcp needs to know the tools. Add --detect for the ones set up here, or --agent <ids>.",
    );
  }
  return { named, detect, mcp, print, dir };
}

function refuseOverOldSetup(root: string): void {
  if (removable(findOldSetup(root)).length === 0) return;
  throw new UsageError(
    "the old `codemap agents init` set this project up. Run `codemap agents uninstall` first, then this again.",
  );
}

function installInto(root: string, dir: string): boolean {
  const files = installAgents({ root, tools: [], includeShared: false, dir });
  printFiles(files);
  console.log(`Check it with: codemap agents status --dir ${dir}`);
  return isAllDone(files);
}

function isAllDone(files: readonly AgentFile[]): boolean {
  return files.every(({ state }) => state !== "kept");
}

function printUnreached(tools: readonly AgentTool[]): void {
  for (const { id, name, skills } of tools) {
    if (skills === SHARED_SKILLS) continue;
    console.log(
      `${name} is set up here too, but reads ${skills} instead. Add it with: codemap agents install --agent ${id}`,
    );
  }
}

function printWithoutMcp(tools: readonly AgentTool[]): void {
  if (tools.length === 0) {
    console.log(
      "No tool is set up here, so there is no MCP entry. Name the tool with --agent.",
    );
  }
  for (const { id } of tools.filter(({ mcp }) => mcp === undefined)) {
    console.log(`${id} gets no MCP entry: Codemap knows no MCP config for it.`);
  }
}

async function install(root: string, args: string[]): Promise<boolean> {
  const { named, detect, mcp, print, dir } = parseInstallFlags(args);
  if (dir !== undefined) return installInto(root, dir);
  const detected = detectAgentTools(root);
  const tools = [...new Set([...named, ...(detect ? detected : [])])];
  const entryFor = mcp ? await mcpEntries(root) : undefined;
  if (print && entryFor !== undefined) {
    printSnippets(mcpSnippets(tools, entryFor));
    printWithoutMcp(tools);
    return true;
  }
  refuseOverOldSetup(root);
  const includeShared = detect || named.length === 0;
  const files = installAgents({ root, tools, includeShared, entryFor });
  printFiles(files);
  if (tools.length === 0) printUnreached(detected);
  if (mcp) printWithoutMcp(tools);
  const shown = tools.filter((tool) => tool.mcp?.format === "toml");
  if (entryFor !== undefined && shown.length > 0) {
    console.log("\nCodemap doesn't edit this file. Add the entry yourself:");
    printSnippets(mcpSnippets(shown, entryFor));
  }
  return isAllDone(files);
}

function dirOption(args: string[]): string | undefined {
  const { values } = parseArgs({ args, options: { dir: { type: "string" } } });
  return parseDir(values.dir);
}

function describeOld({ path, note }: OldFile): AgentFile {
  return note === undefined
    ? {
        state: "old way",
        path,
        note: "from `codemap agents init`. Remove it with `codemap agents uninstall`",
      }
    : { state: "kept", path, note };
}

async function status(root: string, args: string[]): Promise<boolean> {
  const dir = dirOption(args);
  const { files, versions } = await agentsStatus(root, dir);
  const named = new Set(files.map(({ path }) => path));
  const old = (dir === undefined ? findOldSetup(root) : []).filter(
    ({ path }) => !named.has(path),
  );
  const oursBefore = old.filter(({ isNeverOurs }) => !isNeverOurs);
  printFiles([...files, ...old.map(describeOld)]);
  if (files.length + oursBefore.length === 0) {
    console.log(
      "Nothing is installed here. Start with: codemap agents install",
    );
    return false;
  }
  if (versions.length > 0) {
    console.log(`Last written by Codemap ${versions.join(" and ")}`);
  }
  return (
    oursBefore.length === 0 &&
    files.every(({ state }) => state === "up to date")
  );
}

function removeOldSetup(root: string): AgentFile[] {
  return findOldSetup(root).map(({ path, note, remove }) => {
    if (remove === undefined) return { state: "kept", path, note };
    try {
      remove();
      return { state: "removed", path };
    } catch (error) {
      return { state: "kept", path, note: reasonOf(error) };
    }
  });
}

async function uninstall(root: string, args: string[]): Promise<boolean> {
  const dir = dirOption(args);
  const files = await uninstallAgents(root, dir);
  if (dir === undefined) {
    const named = new Set(files.map(({ path }) => path));
    files.push(...removeOldSetup(root).filter(({ path }) => !named.has(path)));
  }
  printFiles(files);
  if (files.length === 0) console.log("Nothing to remove.");
  const userWide = dir === undefined ? findOldUserWideFile() : undefined;
  if (userWide !== undefined) {
    console.log(
      `${userWide} has a codemap entry from \`agents init\`. It counts for all your projects, so remove it yourself when no project needs it.`,
    );
  }
  return isAllDone(files);
}

const COMMANDS: Readonly<
  Record<string, (root: string, args: string[]) => Promise<boolean>>
> = { install, status, uninstall };

function isUsageError(error: unknown): error is Error {
  return (
    error instanceof UsageError ||
    (error instanceof TypeError &&
      "code" in error &&
      String(error.code).startsWith("ERR_PARSE_ARGS_"))
  );
}

export async function runAgentsCmd(
  root: string,
  [name, ...args]: string[],
): Promise<boolean> {
  const wantsHelp = [name, ...args].some((a) => a === "--help" || a === "-h");
  if (name === undefined || wantsHelp) {
    printHelp();
    return true;
  }
  const command = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
  try {
    if (name === "init") {
      throw new UsageError(
        "`agents init` is gone. Use `codemap agents install`, and `codemap agents uninstall` first where `init` ran before.",
      );
    }
    if (command === undefined) {
      throw new UsageError(`unknown command "agents ${name}".`);
    }
    return await command(resolve(root), args);
  } catch (error) {
    const prefix = reasonOf(error).startsWith("codemap") ? "" : "codemap: ";
    console.error(prefix + reasonOf(error));
    if (isUsageError(error)) {
      console.error("Run `codemap agents --help` for usage.");
    }
    return false;
  }
}
