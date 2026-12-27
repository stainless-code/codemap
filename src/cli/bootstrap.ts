import { resolve } from "node:path";

import { CHANGE_FACTS } from "../application/change-facts-name";
import { chooseProjectRoot } from "../project-root";
import { RENAMED_COMMANDS, removedMessage, renamedMessage } from "../renames";
import { createTypedPaths } from "../typed-paths";
import { CODEMAP_VERSION } from "../version";

/**
 * Printed for `codemap --help` / `-h` (must run before config or DB access).
 */
export function printCliUsage(): void {
  console.log(`Usage: codemap [options] [command]

Index (default): update .codemap/index.db of the project.
  codemap [--root DIR] [--config FILE] [--full]
  codemap [--root DIR] [--config FILE] --files <paths...>

Query:
  codemap query [--json] "<SQL>"
  codemap query [--json] --recipe <id>
  codemap query --ephemeral "<SQL>"    # in-memory index; writes nothing to <state-dir>/
  codemap recipes [<term>] [--json]   # browse or search recipes
  codemap query batch [--stdin | --file <path>] [--summary | --no-summary] [--changed-since <ref>] [--group-by <mode>] [--compact]

Short names for some recipes (they take the flags of query):
  codemap no-callers        # query --recipe exported-functions-without-callers
  codemap deprecated        # query --recipe deprecated-symbols
  codemap boundaries        # query --recipe rule-violations --params kind=boundary
  codemap most-imported     # query --recipe fan-in
  codemap least-covered     # query --recipe exports-by-coverage

Context (an overview of the project as JSON, for agents):
  codemap context [--compact] [--for "<intent>"] [--include-snippets]

Facts about a change (what it touches, who uses that, size, tests):
  codemap ${CHANGE_FACTS} [--base <ref>] [--limit N] [--json]

Verify (check that rows cited from \`query --surface <file>\` are still true):
  codemap verify --surface <file> --cite <signal_id> | --doc <path> [--json]

Gates (evaluate configured SQL and recipe thresholds; refreshes the index like query):
  codemap gate [--base <ref>] [--no-auto-index] [--json] [--list]
  codemap gate --init [--write] [--json]     # gates to start with

Agents:
  codemap agents install|status|uninstall    # the skill and MCP entry for coding agents (see codemap agents --help)
  codemap skill [<topic>|--full]             # topic index (default), one topic, or full markdown
  codemap rule                               # live full rule markdown

PR comment (reports of changes, gate and query → one Markdown comment):
  codemap pr-comment <report>... [--json]   # - for stdin

MCP server (Model Context Protocol — for agent hosts):
  codemap mcp                                        # stdio JSON-RPC (19 tools; watcher default-ON)
  # CLI parity: query batch, trace, explore, file, schema, context --include-snippets

HTTP server (for non-MCP consumers — CI scripts, curl, IDE plugins):
  codemap serve [--host 127.0.0.1] [--port 7878] [--token <secret>]   # token required on non-loopback; watcher default-ON

Watch mode (long-running; keeps .codemap/index.db fresh on file edits):
  codemap watch [--debounce 250] [--quiet]
  codemap mcp · codemap serve                        # transport + watcher (default-ON since 2026-05)
  codemap mcp --no-watch · CODEMAP_WATCH=0           # opt out for one-shot calls

Text search (every place in the real files, with the function around it):
  codemap search <text>... [--regex] [-i] [-w] [--in <path>] [--only code|tests|other] [-C <N>] [--limit <N>] [--json]

Targeted reads (precise lookup by symbol name):
  codemap show <name> [--kind <k>] [--in <path>] [--source] [--json]   # file:line + signature, or the code too
  codemap file <path> [--compact]                                      # symbols, imports, exports and coverage of one file
  codemap schema [--compact]                                           # tables and columns of the index

How functions are connected (with their code):
  codemap trace --from <sym> --to <sym> [--max-depth N] [--via <b>] [--budget-chars N] [--compact]
  codemap explore <name>... [--in <path>] [--depth N] [--kind <k>] [--budget-chars N] [--compact]

Impact (who calls a function or imports a file, and what it calls or imports itself):
  codemap impact <target> [--in <path>] [--direction up|down|both] [--depth N] [--via <b>] [--limit N] [--skip-via-base] [--summary] [--json]

Affected tests (the test files that import what changed):
  codemap affected [--stdin] [--changed-since <ref>] [--json] [<path>...]

Apply (write the edits of a recipe, or your own, to the files):
  codemap apply <recipe-id> [--params k=v[,k=v]] [--dry-run] [--yes] [--json]
  codemap apply --rows -|<file.json>
  codemap rename <old> <new> [--define-in <file_path> [--define-line <n>]] [--in-file <prefix>] [--kind <k>] [apply flags...]   # or: rename --params old=…,new=… — alias → apply rename-preview
  (see codemap apply --help for --force, --until-empty, --commit; codemap rename --help)

Coverage ingest (Istanbul JSON or LCOV from any test runner):
  codemap ingest-coverage <path> [--json]      # path = file or dir; format auto-detected

Other:
  codemap unlock [--force]     Remove stale cross-process index lock
  codemap version
  codemap --version, -V

Paths you type are read from the current folder, or else from the project.
Paths in answers count from the project.

Environment: CODEMAP_ROOT (same as --root), CODEMAP_STATE_DIR (same as --state-dir)

Options:
  --root DIR      Project folder. Default: from the current one up to the root of the
                  Git repository, the nearest folder with a config in .codemap/,
                  else the topmost one with an index, else the root of the
                  repository
  --full          Full rebuild
  --state-dir DIR State directory for codemap-managed files (default .codemap/ under root)
  --performance   Print time and peak memory of each phase, and the 10 slowest
                  files of a full rebuild
  --churn-since REF
                  Only count git commits after REF for file_churn ingest
                  (overrides config churn.since)
  --with-churn-lines
                  Count added and removed lines per file in Git's history
                  (until churn.lines changes in the config)
  --with-clones   Look for copied code (until clones changes in the config)
  --help, -h      Show this help
`);
}

export function printVersion(): void {
  console.log(CODEMAP_VERSION);
}

/** Exits 1 on missing paths or flags where operands are required. */
export function parseIndexFilesArgs(rest: string[]): string[] | null {
  if (rest[0] !== "--files") return null;
  const files: string[] = [];
  for (let i = 1; i < rest.length; i++) {
    const a = rest[i];
    if (a.startsWith("-")) {
      console.error(`codemap: unexpected option "${a}" after --files`);
      console.error("Run codemap --help for usage.");
      process.exit(1);
    }
    files.push(a);
  }
  if (files.length === 0) {
    console.error("codemap: --files requires at least one path");
    console.error("Run codemap --help for usage.");
    process.exit(1);
  }
  return files;
}

/** Reject unknown flags/args for index mode before config or DB access. */
export function validateIndexModeArgs(rest: string[]): void {
  if (rest.length === 0) return;
  if (rest.includes("--files") && rest[0] !== "--files") {
    console.error("codemap: --files must be the first index option");
    console.error("Run codemap --help for usage.");
    process.exit(1);
  }
  if (rest[0] === "query") return;
  if (rest[0] === "context") return;
  if (rest[0] === "verify") return;
  if (rest[0] === "gate") return;
  if (rest[0] === "mcp") return;
  if (rest[0] === "serve") return;
  if (rest[0] === "watch") return;
  if (rest[0] === "search") return;
  if (rest[0] === "show") return;
  if (rest[0] === "impact") return;
  if (rest[0] === "affected") return;
  if (rest[0] === CHANGE_FACTS) return;
  if (rest[0] === "apply") return;
  if (rest[0] === "ingest-coverage") return;
  if (rest[0] === "pr-comment") return;
  if (rest[0] === "trace") return;
  if (rest[0] === "explore") return;
  if (rest[0] === "file") return;
  if (rest[0] === "schema") return;
  if (rest[0] === "unlock") return;

  let i = 0;
  while (i < rest.length) {
    const a = rest[i];
    if (
      a === "--full" ||
      a === "--performance" ||
      a === "--with-clones" ||
      a === "--with-churn-lines"
    ) {
      i++;
      continue;
    }
    if (a === "--churn-since") {
      if (i + 1 >= rest.length || rest[i + 1].startsWith("-")) {
        console.error("codemap: --churn-since requires a git revision");
        process.exit(1);
      }
      i += 2;
      continue;
    }
    if (a === "--files") {
      i++;
      const start = i;
      while (i < rest.length && !rest[i].startsWith("-")) i++;
      if (i === start) {
        console.error("codemap: --files requires at least one path");
        console.error("Run codemap --help for usage.");
        process.exit(1);
      }
      continue;
    }
    if (a.startsWith("-")) {
      console.error(`codemap: ${removedMessage(a) ?? `unknown option "${a}"`}`);
      console.error("Run codemap --help for usage.");
      process.exit(1);
    }
    console.error(
      `codemap: ${renamedMessage(RENAMED_COMMANDS, a) ?? removedMessage(a) ?? `unexpected argument "${a}"`}`,
    );
    console.error("Run codemap --help for usage.");
    process.exit(1);
  }
}

export function parseBootstrapArgs(argv: string[]) {
  let given: string | undefined;
  let configFile: string | undefined;
  let stateDir: string | undefined;
  let clonesCli: boolean | undefined;
  let churnLinesCli: boolean | undefined;
  let churnSinceCli: string | undefined;
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      rest.push(...argv.slice(i));
      break;
    }
    if (a === "--root" && argv[i + 1]) {
      given = argv[++i];
      continue;
    }
    if (a === "--config" && argv[i + 1]) {
      configFile = argv[++i];
      continue;
    }
    if (a === "--state-dir" && argv[i + 1]) {
      stateDir = argv[++i];
      continue;
    }
    if (a === "--with-clones") {
      clonesCli = true;
      rest.push(a);
      continue;
    }
    if (a === "--with-churn-lines") {
      churnLinesCli = true;
      rest.push(a);
      continue;
    }
    if (a === "--churn-since" && argv[i + 1]) {
      churnSinceCli = argv[++i];
      rest.push("--churn-since", churnSinceCli);
      continue;
    }
    rest.push(a);
  }
  if (!stateDir) stateDir = process.env.CODEMAP_STATE_DIR;
  const { root, isAboveHere } = chooseProjectRoot({ given, stateDir });
  const typed = createTypedPaths(root);
  return {
    root,
    isAboveHere,
    typed,
    configFile: configFile && resolve(typed.toOpen(configFile)),
    stateDir,
    clonesCli,
    churnLinesCli,
    churnSinceCli,
    rest,
  };
}
