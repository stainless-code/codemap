import {
  DEFAULT_CHANGE_LIMIT,
  resolveBaseOfChange,
} from "../application/change-facts";
import { CHANGE_FACTS } from "../application/change-facts-name";
import { readConfigWithoutRunning } from "../application/config-text";
import { readBaseSource, unusableBaseConfig } from "../application/gate-source";
import { resolveStateDir } from "../application/state-dir";
import { handleChanges } from "../application/tool-handlers";
import { canonicalFsPath } from "../path-containment";
import { getProjectRoot } from "../runtime";
import type { BootstrapCodemapOpts } from "./bootstrap-codemap";
import { bootstrapCodemap } from "./bootstrap-codemap";
import { emitJsonError, emitToolResult } from "./emit-tool-result";
import { splitFlag } from "./split-flag";

const COMMAND = `codemap ${CHANGE_FACTS}`;

export function printChangesCmdHelp(): void {
  console.log(`Usage: ${COMMAND} [--base <ref>] [--limit <N>] [--json]

Facts about a change, for whoever reviews or continues it. The change starts at
the merge base of <ref> and HEAD and ends at the working tree, with uncommitted
and untracked files.

For each function, method, class, component, type and constant at the top level
of a file that was added, changed, removed or moved:
  - the files that use it, and how many of them this change doesn't touch
  - lines and cognitive complexity before and after, with the share of this
    project's functions that have a smaller value
  - test files that use it, or the nearest one that imports its file
  - coverage, if \`codemap ingest-coverage\` measured it
  - package entries that export it
A class that is new or gone is one entry, with its three most complex methods
below it and all of them in --json.
Also exports that packages gained or lost, removed exports that are still
imported, new import cycles, packages that a package.json gained or lost,
exports and files that lost their last use, changed settings of Codemap, and
what Codemap can't know about this change.

A config.ts or config.js of the working tree never runs: Codemap reads plain
values from its text. If that isn't enough, the config of the merge base counts.

Order: files outside the change that use the declaration, then the difference
in lines. Added declarations that nothing outside the change but tests uses and
no package entry exports come last, with one short line each. Declarations in
test files are not listed.

Flags:
  --base <ref>   Branch, tag or commit (default HEAD: uncommitted work only).
                 The first run for a base commit builds its index under
                 .codemap/audit-cache/; later runs reuse it.
  --limit <N>    Declarations to list (default ${DEFAULT_CHANGE_LIMIT}, -1 for all). The last line says
                 how many are missing, methods of new classes included.
  --json         JSON with every place of use, instead of Markdown.
  --help, -h     Show this help.

Examples:
  ${COMMAND} --base main
  ${COMMAND} --base origin/main --json
  ${COMMAND} --base main | gh pr comment <number> -F -
`);
}

interface ChangesRun {
  base: string | undefined;
  limit: number | undefined;
  json: boolean;
}

export function parseChangesRest(
  rest: string[],
):
  | { kind: "help" }
  | { kind: "error"; message: string }
  | ({ kind: "run" } & ChangesRun) {
  const error = (message: string) => ({
    kind: "error" as const,
    message: `${COMMAND}: ${message}`,
  });
  const run: ChangesRun = { base: undefined, limit: undefined, json: false };
  for (let i = 1; i < rest.length; i++) {
    const [flag, inline] = splitFlag(rest[i]!);
    if (flag === "--help" || flag === "-h") return { kind: "help" };
    if (flag === "--json") {
      run.json = true;
    } else if (flag === "--base") {
      const base = inline ?? rest[++i];
      if (!base || base.startsWith("-")) {
        return error('"--base" needs a branch, tag or commit.');
      }
      run.base = base;
    } else if (flag === "--limit") {
      const limit = Number(inline ?? rest[++i] ?? Number.NaN);
      if (!Number.isInteger(limit) || limit < -1) {
        return error('"--limit" needs a whole number, or -1 for all.');
      }
      run.limit = limit;
    } else if (flag.startsWith("-")) {
      return error(`unknown option "${flag}". See \`${COMMAND} --help\`.`);
    } else {
      return error(`unexpected "${flag}". A ref goes after --base.`);
    }
  }
  return { kind: "run", ...run };
}

async function bootstrapWithoutRunningConfig(
  opts: BootstrapCodemapOpts,
  base = "HEAD",
): Promise<void> {
  const root = canonicalFsPath(opts.root);
  const stateDir = resolveStateDir({ root, cliFlag: opts.stateDir });
  const location = { root, stateDir, configFile: opts.configFile };
  const head = await readConfigWithoutRunning(location);
  if (head !== undefined) {
    return bootstrapCodemap({ ...opts, userConfig: head });
  }
  const sha = resolveBaseOfChange(base, root);
  try {
    const { config } = await readBaseSource(sha, location);
    const userConfig = { ...config, autoIndex: true };
    await bootstrapCodemap({ ...opts, userConfig });
  } catch (error) {
    throw new Error(`${COMMAND}: ${unusableBaseConfig(sha, error)}`, {
      cause: error,
    });
  }
}

export async function runChangesCmd(
  opts: ChangesRun & {
    root: string;
    configFile: string | undefined;
    stateDir?: string | undefined;
  },
): Promise<void> {
  const { base, limit, json } = opts;
  try {
    await bootstrapWithoutRunningConfig(opts, base);
    const result = await handleChanges(
      { base, limit, format: json ? "json" : "markdown" },
      getProjectRoot(),
    );
    emitToolResult(result, { json, pretty: false });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (json) emitJsonError(message);
    else {
      console.error(message);
      process.exitCode = 1;
    }
  }
}
