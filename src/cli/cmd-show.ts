import type { IndexFreshness } from "../application/index-freshness";
import {
  readFreshLookup,
  reportQueryFreshness,
} from "../application/query-freshness";
import { buildShowResult } from "../application/show-engine";
import type { ShowResult } from "../application/show-engine";
import {
  exactLookupScope,
  executeShowLookup,
  formatShowSearchSqlForQuery,
  resolveShowLookupMode,
} from "../application/show-search-mode";
import { closeDb, openDb } from "../db";
import { getProjectRoot } from "../runtime";
import { bootstrapCodemap } from "./bootstrap-codemap";
import { parseShowSnippetRest } from "./show-snippet-args";
import {
  buildExactNameEmptyMessage,
  emitErrorMaybeJson,
} from "./show-snippet-render";

interface ShowOpts {
  root: string;
  configFile: string | undefined;
  stateDir?: string | undefined;
  name: string | undefined;
  kind: string | undefined;
  inPath: string | undefined;
  query: string | undefined;
  printSql: boolean;
  json: boolean;
}

export function printShowCmdHelp(): void {
  console.log(`Usage: codemap show <name> [--kind <kind>] [--in <path>] [--json]
       codemap show --query '<field:value …>' [--print-sql] [--json]

Look up symbol(s) by exact name and return file_path:line_start-line_end +
signature. One-step lookup that beats composing
\`SELECT … FROM symbols WHERE name = ?\` by hand.

Lookup tiers:
  Fast (equality index) — positional <name>, or \`name:<Token>\` with no
  % wildcard and no other query fields (same rows as exact <name>).
  Slow (broader scan) — \`name:\` with % as wildcard, multi-field query,
  free-text tokens (name LIKE).

It looks at names only. To find a text in the files, use codemap search <text>.

Field-qualified search (--query):
  kind:<kind>        Exact symbols.kind (function, class, const, …).
  name:<pattern>     Case-sensitive. % stands for any characters: Auth% starts
                     with, %Auth ends with. Without %: the exact name when it
                     is the only field, else any name that contains it. _ is
                     an ordinary character.
  path:<path>        File scope — directory prefix or exact file path.
  in:<glob>          SQLite GLOB on file_path (e.g. in:src/**/*.ts).
  Free text          Unqualified tokens → slow tier: names that contain each.

Args:
  <name>             Exact symbol name (case-sensitive). Omit when using
                     --query.

Flags:
  --query <q>        Field-qualified discovery search (see above).
  --print-sql        With --query, print generated SQL and exit.
  --kind <kind>      Filter by symbols.kind (exact-name mode only).
  --in <path>        Filter by file scope (exact-name mode only).
  --json             Emit the JSON envelope (always wrapped in {matches}).
  --help, -h         Show this help.

Output (JSON, all cases):
  { "matches": [ {name, kind, file_path, line_start, line_end, signature,
                  name_line, name_column_start, name_column_end, ...}, ... ],
    "disambiguation"?: { "n": <count>, "by_kind": {...}, "files": [...], "hint": "..." } }

Examples:
  codemap show runQueryCmd
  codemap show foo --kind function
  codemap show --query 'kind:function name:Auth path:src/'
  codemap show --query 'name:"useQuery"' --json
  codemap show --query 'Auth'
  codemap show --query 'kind:function name:foo' --print-sql
`);
}

export function parseShowRest(rest: string[]) {
  return parseShowSnippetRest(rest, { verb: "show", allowPrintSql: true });
}

export async function runShowCmd(opts: ShowOpts): Promise<void> {
  try {
    await bootstrapCodemap(opts);
    const projectRoot = getProjectRoot();

    if (opts.printSql && opts.query !== undefined) {
      runShowPrintSql(opts.query, projectRoot);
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
        const matches = executeShowLookup(db, mode, opts.kind);
        const isQuery = mode.kind === "query";
        renderShowMatches(matches, {
          json: opts.json,
          isQuery,
          emptyMessage: isQuery
            ? `codemap show: no symbols matched --query "${opts.query}". Try --print-sql to inspect the generated SQL, or \`codemap search <text>\` to find a text in the files.`
            : buildExactNameEmptyMessage(
                "show",
                opts.name!,
                opts.kind,
                mode.kind === "exact" ? mode.inPath : undefined,
              ),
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

function runShowPrintSql(query: string, projectRoot: string): void {
  const result = formatShowSearchSqlForQuery(query, projectRoot);
  if (!result.ok) {
    console.error(`codemap show: ${result.error}`);
    process.exitCode = 1;
    return;
  }
  console.log(result.sql);
}

function renderShowMatches(
  matches: ReturnType<typeof executeShowLookup>,
  opts: {
    json: boolean;
    emptyMessage: string;
    isQuery: boolean;
  },
): void {
  if (matches.length === 0) {
    if (opts.isQuery) {
      if (opts.json) {
        console.log(JSON.stringify(buildShowResult([])));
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
    console.log(`${m.file_path}:${m.line_start}-${m.line_end}`);
    const parent =
      result.disambiguation && m.parent_name ? ` (in ${m.parent_name})` : "";
    console.log(`  ${m.signature}${parent}`);
  }
  if (result.disambiguation !== undefined) {
    console.error(
      `\n# ${result.disambiguation.n} matches — ${result.disambiguation.hint}`,
    );
  }
}
