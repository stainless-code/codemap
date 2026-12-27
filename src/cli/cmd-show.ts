import type { IndexFreshness } from "../application/index-freshness";
import {
  readFreshLookup,
  reportQueryFreshness,
} from "../application/query-freshness";
import { buildShowResult, withSource } from "../application/show-engine";
import type { ShowResult } from "../application/show-engine";
import {
  exactLookupScope,
  executeShowLookup,
  formatShowSearchSqlForQuery,
  resolveShowLookupMode,
  validateShowLookupArgs,
} from "../application/show-search-mode";
import { closeDb, openDb } from "../db";
import { getProjectRoot } from "../runtime";
import { bootstrapCodemap } from "./bootstrap-codemap";
import { emitErrorMaybeJson } from "./emit-tool-result";

interface ShowOpts {
  root: string;
  configFile: string | undefined;
  stateDir?: string | undefined;
  name: string | undefined;
  kind: string | undefined;
  inPath: string | undefined;
  query: string | undefined;
  withFts: boolean;
  printSql: boolean;
  source: boolean;
  json: boolean;
}

export function printShowCmdHelp(): void {
  console.log(`Usage: codemap show <name> [--kind <kind>] [--in <path>] [--source] [--json]
       codemap show --query '<field:value …>' [--with-fts] [--print-sql] [--source] [--json]

Look up symbol(s) by exact name and return file_path:line_start-line_end +
signature, with --source also the code. One-step lookup that beats composing
\`SELECT … FROM symbols WHERE name = ?\` by hand.

Lookup tiers:
  Fast (equality index) — positional <name>, or \`name:<Token>\` with no
  % wildcard and no other query fields (same rows as exact <name>).
  Slow (broader scan) — \`name:\` with % as wildcard, multi-field query,
  free-text tokens (name LIKE or source_fts when --with-fts / fts5: true).

Field-qualified search (--query):
  kind:<kind>        Exact symbols.kind (function, class, const, …).
  name:<pattern>     Case-sensitive. % stands for any characters: Auth% starts
                     with, %Auth ends with. Without %: the exact name when it
                     is the only field, else any name that contains it. _ is
                     an ordinary character.
  path:<path>        File scope — directory prefix or exact file path.
  in:<glob>          SQLite GLOB on file_path (e.g. in:src/**/*.ts).
  Free text          Unqualified tokens → slow tier (name LIKE or source_fts).
                     With FTS, matches file bodies — returns all symbols in
                     matching files (not symbol-level body hits).

Args:
  <name>             Exact symbol name (case-sensitive). Omit when using
                     --query.

Flags:
  --query <q>        Field-qualified discovery search (see above).
  --with-fts         Force FTS for free-text tokens (also on when fts5: true
                     in config and source_fts is populated).
  --print-sql        With --query, print generated SQL and exit (opens DB
                     only when FTS probe needs source_fts).
  --source           Add the code of each symbol, read from disk. [STALE] marks
                     a file that changed since it was indexed, so the lines may
                     have moved; [MISSING] one that is gone.
  --kind <kind>      Filter by symbols.kind (exact-name mode only).
  --in <path>        Filter by file scope (exact-name mode only).
  --json             Emit the JSON envelope (always wrapped in {matches}).
  --help, -h         Show this help.

Output (JSON, all cases):
  { "matches": [ {name, kind, file_path, line_start, line_end, signature,
                  name_line, name_column_start, name_column_end, ...}, ... ],
    "disambiguation"?: { "n": <count>, "by_kind": {...}, "files": [...], "hint": "..." },
    "warning"?: "<fts fallback message>" }
With --source each match also has "source", "stale" and "missing".

Examples:
  codemap show runQueryCmd
  codemap show foo --kind function --source
  codemap show --query 'kind:function name:Auth path:src/'
  codemap show --query 'name:"useQuery"' --json
  codemap show --query 'Auth' --with-fts
  codemap show --query 'kind:function name:foo' --print-sql
`);
}

const VALUE_FLAGS = {
  "--query": "query",
  "--kind": "kindFilter",
  "--in": "inPath",
} as const;

export function parseShowRest(rest: string[]) {
  if (rest[0] !== "show") throw new Error("parseShowRest: expected show");

  const error = (message: string) => ({
    kind: "error" as const,
    message: `codemap show: ${message}`,
  });
  const run = {
    kind: "run" as const,
    name: undefined as string | undefined,
    kindFilter: undefined as string | undefined,
    inPath: undefined as string | undefined,
    query: undefined as string | undefined,
    withFts: false,
    printSql: false,
    source: false,
    json: false,
  };

  for (let i = 1; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === "--help" || a === "-h") return { kind: "help" as const };
    if (a === "--json") run.json = true;
    else if (a === "--with-fts") run.withFts = true;
    else if (a === "--print-sql") run.printSql = true;
    else if (a === "--source") run.source = true;
    else if (a === "--query" || a === "--kind" || a === "--in") {
      const value = rest[++i];
      if (value === undefined || value.startsWith("-")) {
        return error(`"${a}" requires a value.`);
      }
      run[VALUE_FLAGS[a]] = value;
    } else if (a.startsWith("-")) {
      return error(
        `unknown option "${a}". Run \`codemap show --help\` for usage.`,
      );
    } else if (run.name !== undefined) {
      return error(
        `unexpected extra argument "${a}". Pass exactly one symbol name or use --query.`,
      );
    } else run.name = a;
  }

  if (run.printSql && run.query === undefined) {
    return error('"--print-sql" requires --query.');
  }
  const validation = validateShowLookupArgs({
    name: run.name,
    query: run.query,
    kind: run.kindFilter,
    in: run.inPath,
  });
  return validation.ok ? run : error(cliValidationMessage(validation.error));
}

function cliValidationMessage(error: string): string {
  if (error === "name or query is required.") {
    return "missing <name> or --query. Run `codemap show --help` for usage.";
  }
  if (error === "pass either name or query, not both.") {
    return "pass either <name> or --query, not both.";
  }
  if (
    error ===
    "kind / in apply to exact-name lookup only; use kind: / path: / in: inside query."
  ) {
    return "--kind / --in apply to exact-name mode only; use kind: / path: / in: inside --query.";
  }
  return error;
}

function exactNameEmptyMessage(
  name: string,
  kind: string | undefined,
  inPath: string | undefined,
): string {
  const filters = [
    ...(kind === undefined ? [] : [`kind = "${kind}"`]),
    ...(inPath === undefined ? [] : [`in = "${inPath}"`]),
  ].join(", ");
  const sqlName = name.replace(/'/g, "''");
  return `codemap show: no symbol named "${name}"${filters && ` (filters: ${filters})`}. Try \`codemap show --query 'name:${sqlName}'\` or \`codemap query --json "SELECT name, file_path FROM symbols WHERE name LIKE '%${sqlName}%'"\` for fuzzy lookup.`;
}

export async function runShowCmd(opts: ShowOpts): Promise<void> {
  try {
    await bootstrapCodemap(opts);
    const projectRoot = getProjectRoot();

    if (opts.printSql && opts.query !== undefined) {
      runShowPrintSql(opts.query, projectRoot, opts.withFts);
      return;
    }

    const mode = resolveShowLookupMode(
      {
        name: opts.name,
        query: opts.query,
        kind: opts.kind,
        in: opts.inPath,
      },
      projectRoot,
    );
    if (!mode.ok) {
      emitErrorMaybeJson(`codemap show: ${mode.error}`, opts.json);
      return;
    }

    const answer = (freshness: IndexFreshness | null) => {
      reportQueryFreshness(freshness);
      const db = openDb();
      try {
        const { matches, warning } = executeShowLookup(db, mode, {
          withFtsCli: opts.withFts,
          exactKind: opts.kind,
        });
        if (warning !== undefined) {
          console.error(`codemap show: ${warning}`);
        }

        const shown = opts.source
          ? withSource(db, matches, projectRoot)
          : matches;
        renderShowMatches(shown, {
          json: opts.json,
          warning,
          isQuery: mode.kind === "query",
          emptyMessage:
            mode.kind === "query"
              ? `codemap show: no symbols matched --query "${opts.query}". Try --print-sql to inspect the generated SQL.`
              : exactNameEmptyMessage(mode.name, opts.kind, mode.inPath),
        });
      } finally {
        closeDb(db, { readonly: true });
      }
    };
    await readFreshLookup("codemap show", answer, exactLookupScope(mode));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    emitErrorMaybeJson(msg, opts.json);
  }
}

function runShowPrintSql(
  query: string,
  projectRoot: string,
  withFtsCli: boolean,
): void {
  let db: ReturnType<typeof openDb> | undefined;
  try {
    db = openDb();
  } catch {
    db = undefined;
  }

  try {
    const result = formatShowSearchSqlForQuery(query, projectRoot, {
      withFtsCli,
      db,
    });
    if (!result.ok) {
      console.error(`codemap show: ${result.error}`);
      process.exitCode = 1;
      return;
    }
    if (result.warning !== undefined) {
      console.error(`codemap show: ${result.warning}`);
    }
    console.log(result.sql);
  } finally {
    if (db !== undefined) {
      closeDb(db, { readonly: true });
    }
  }
}

function renderShowMatches(
  matches: ShowResult["matches"],
  opts: {
    json: boolean;
    emptyMessage: string;
    warning?: string | undefined;
    isQuery: boolean;
  },
): void {
  if (matches.length === 0) {
    if (opts.isQuery) {
      const empty = buildShowResult([]);
      if (opts.warning !== undefined) empty.warning = opts.warning;
      if (opts.json) {
        console.log(JSON.stringify(empty));
        return;
      }
      console.error(opts.emptyMessage);
      process.exitCode = 1;
      return;
    }
    emitErrorMaybeJson(opts.emptyMessage, opts.json);
    return;
  }

  const result = buildShowResult(matches);
  if (opts.warning !== undefined) result.warning = opts.warning;
  if (opts.json) {
    console.log(JSON.stringify(result));
    return;
  }
  renderTerminal(result);
}

function renderTerminal(result: ShowResult): void {
  for (let i = 0; i < result.matches.length; i++) {
    const m = result.matches[i]!;
    if (i > 0) console.log("");
    console.log(
      `${m.file_path}:${m.line_start}-${m.line_end}${m.stale ? " [STALE]" : ""}${m.missing ? " [MISSING]" : ""}`,
    );
    const parent =
      result.disambiguation && m.parent_name ? ` (in ${m.parent_name})` : "";
    console.log(`  ${m.signature}${parent}`);
    if (m.source !== undefined) console.log(m.source);
  }
  if (result.disambiguation !== undefined) {
    console.error(
      `\n# ${result.disambiguation.n} matches — ${result.disambiguation.hint}`,
    );
  }
  if (result.matches.some(({ stale }) => stale)) {
    console.error(
      "\n# [STALE]: the file changed since it was indexed. Run `codemap` to update the index.",
    );
  }
}
