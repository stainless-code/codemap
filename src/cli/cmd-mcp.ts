import { runMcpServer } from "../application/mcp-server";
import {
  applyWatchPolicy,
  envWatchDefaultOn,
} from "../application/watch-policy";
import { DEFAULT_DEBOUNCE_MS } from "../application/watcher";
import { CODEMAP_VERSION } from "../version";
import { consumeDebounceFlag } from "./cmd-watch";

export function parseMcpRest(rest: string[]):
  | { kind: "help" }
  | { kind: "error"; message: string }
  | {
      kind: "run";
      watch: boolean;
      debounceMs: number;
    } {
  if (rest[0] !== "mcp") {
    throw new Error("parseMcpRest: expected mcp");
  }

  let watch = envWatchDefaultOn(process.env);
  let debounceMs = DEFAULT_DEBOUNCE_MS;

  for (let i = 1; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === "--help" || a === "-h") return { kind: "help" };
    if (a === "--watch") {
      watch = true;
      continue;
    }
    if (a === "--no-watch") {
      watch = false;
      continue;
    }
    const debounce = consumeDebounceFlag(rest, i, "codemap mcp");
    if (debounce?.kind === "error") return debounce;
    if (debounce?.kind === "value") {
      debounceMs = debounce.debounceMs;
      i = debounce.nextIndex - 1;
      continue;
    }
    return {
      kind: "error",
      message: `codemap mcp: unknown option "${a}". Run \`codemap mcp --help\` for usage.`,
    };
  }

  return { kind: "run", watch, debounceMs };
}

export function printMcpCmdHelp(): void {
  console.log(`Usage: codemap mcp

Spawns an MCP (Model Context Protocol) server on stdio. Designed to be
launched by an agent host (Claude Code, Cursor, Codex, generic MCP
clients) — JSON-RPC on stdin/stdout, logs on stderr.

Tools (25; snake_case — mirrors CLI verbs where a shell twin exists):
  query                One read-only SQL statement (optional \`baseline\` for row diff;
                       incompatible with non-json \`format\` / \`group_by\`).
  query_batch          N statements in one round-trip (CLI: codemap query batch).
  query_recipe         Recipe by id (bundled or project-local); \`actions\` once, next to the rows;
                       optional \`baseline\` for row diff (\`actions\` for \`added\`;
                       incompatible with non-json \`format\` / \`group_by\`).
  audit                Structural-drift audit ({head, deltas} envelope).
  gate                 Evaluate the gates defined in project config.
  decision_surface     Result rows with a stable signal_id for citing (no file).
  verify               Check cited signal_ids against a decision surface.
  save_baseline        Snapshot rows under a name (sql or recipe).
  list_baselines       Catalog of saved baselines.
  drop_baseline        Delete a baseline.
  ingest_coverage      Load Istanbul/LCOV/V8 coverage into the index.
  ingest_churn         Load precomputed file_churn JSON into the index
                       (manual rows fill only paths no derived source covers).
  context              Project bootstrap envelope.
  validate             Hash drift rows (stale/missing/unindexed/rejected + reason).
  show                 Symbol metadata: file:line + signature.
  snippet              Same lookup + source text from disk.
  impact               Blast-radius walker; homonym symbols accept in scope.
  changes              Facts about a change: uses, size, tests, exports.
  affected             Reverse-dependency walk to test paths.
  trace                Shortest call path + budget-capped snippets.
  explore              Callers and callees of several symbols, with source.
  node                 One symbol: definition, callers, callees, files.
  apply                Apply recipe diff rows to disk (confirmation gated).
  apply_rows           Apply explicit diff rows (no recipe SQL).
  apply_diff_input     Apply unified diff text (no recipe SQL).

Resources:
  Lazy-cached (constant for the server-process lifetime):
    codemap://schema             DDL of every table (cached after first read).
    codemap://skill              Skill topic index (same as \`codemap skill\`).
    codemap://skill/full         Full skill markdown (\`codemap skill --full\`).
    codemap://skill/{topic}      One skill topic (\`codemap skill <topic>\`).
    codemap://rule               Assembled codemap rule markdown.
    codemap://mcp-instructions   MCP initialize tool-selection playbook.
  Live read-per-call (no caching — see latest indexed state every read):
    codemap://recipes            Full recipe catalog (recency fields stay fresh).
    codemap://recipes/{id}       Single recipe (id, description, sql).
    codemap://files/{path}       Per-file roll-up (symbols, imports,
                                 exports, coverage). URI-encode the path.
                                 CLI: codemap file <path>.
    codemap://symbols/{name}     Symbol lookup; \`?in=<path-prefix>\`
                                 mirrors \`show --in <path>\`. Returns
                                 {matches, disambiguation?}. CLI:
                                 codemap symbols <name>.

Output shape matches each tool's CLI JSON payload (always JSON for
query batch, trace, explore, node, file, schema, symbols, context, ingest_coverage, ingest_churn;
optional \`--json\` on query/show/snippet/impact/affected/validate). MCP wraps payloads
in \`{content: [{type: "text", text: …}]}\`; HTTP returns raw JSON. Run
\`codemap skill\` for the skill topic index, or fetch \`codemap://skill\`
(per topic: \`codemap://skill/<topic>\`; full: \`codemap://skill/full\`)
for query examples.

Flags:
  --watch              [default ON] Boot an in-process file watcher so
                       every tool reads a live index — eliminates the
                       per-request reindex prelude. Default-ON since
                       2026-05; explicit flag kept for backwards-compat
                       with existing launch scripts.
  --no-watch           Opt out of the default watcher. Use when you
                       want one-shot tool calls without the in-process
                       chokidar loop (CI scripts that fire-and-forget,
                       ephemeral indexes, etc.). Same effect as
                       CODEMAP_WATCH=0 / "false" in the environment.
  --debounce <ms>      Coalesce burst events into one reindex after <ms>
                       of quiet (default: ${DEFAULT_DEBOUNCE_MS}). Applies when
                       the watcher is active (default; no-op with --no-watch).
  --help, -h           Show this help.

Global flags (parsed by bootstrap, forwarded to the server):
  --root <dir>      Project root (defaults to cwd; respects CODEMAP_ROOT).
  --config <file>   Config file path (defaults to <state-dir>/config.{ts,js,json},
                    i.e. .codemap/config.{ts,js,json} unless --state-dir overrides).

The server stays running until the MCP client disconnects (stdin EOF,
stdout broken pipe, parent process exit, or SIGINT/SIGTERM). There is
no idle timeout — silence without tool calls does not exit the process
(the IDE host would not reliably respawn it mid-session). With --watch,
the file watcher is drained before exit.

The server answers at once and indexes in the background. A call that needs
the index waits up to 20 seconds for it, then says that it is being built.
`);
}

export async function runMcpCmd(opts: {
  root: string;
  configFile: string | undefined;
  stateDir?: string | undefined;
  watch: boolean;
  debounceMs: number;
}): Promise<void> {
  const { watch } = applyWatchPolicy({
    root: opts.root,
    requestedWatch: opts.watch,
    label: "codemap mcp",
  });
  await runMcpServer({
    version: CODEMAP_VERSION,
    root: opts.root,
    configFile: opts.configFile,
    stateDir: opts.stateDir,
    watch,
    debounceMs: opts.debounceMs,
  });
  // The file watchers are still open and would keep the process alive.
  process.exit();
}
