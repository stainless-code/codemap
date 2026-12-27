export const RENAMED_RECIPES: ReadonlyMap<string, string> = new Map([
  ["churn-complexity-hotspots", "churn-complexity"],
  ["clone-hotspots", "files-by-duplicated-tokens"],
  ["find-leftover-console", "find-console-calls"],
  ["high-cognitive-complexity", "functions-by-cognitive-complexity"],
  ["high-crap-score", "symbols-by-crap-score"],
  ["stale-imports", "unused-imports"],
  ["untested-and-dead", "exported-functions-without-callers"],
  ["worst-covered-exports", "exports-by-coverage"],
]);

export const RENAMED_COMMANDS: ReadonlyMap<string, string> = new Map([
  ["coverage-gaps", "least-covered"],
  ["dead-code", "no-callers"],
  ["hotspots", "most-imported"],
]);

const LOAD_CHURN_FILE =
  'set "churn": { "file": "<path>" } in the Codemap config, which reads the same JSON';
const USE_GIT_APPLY = "use `git apply`";
const USE_SEARCH =
  "use `codemap search <text>`, or the tool `search` over MCP and HTTP";
const NO_VALIDATE =
  "every question updates the index first, and `git status` lists the changed files";

const REMOVED_NAMES: ReadonlyMap<string, string> = new Map([
  ["apply_rows", "use `apply` with the argument `rows`"],
  ["--diff-input", USE_GIT_APPLY],
  ["--with-fts", USE_SEARCH],
  ["apply_diff_input", USE_GIT_APPLY],
  [
    "audit",
    "use `changes` for what a change touched, `gate` for limits, and `query` with a saved baseline to compare rows",
  ],
  ["ingest-churn", LOAD_CHURN_FILE],
  ["ingest_churn", LOAD_CHURN_FILE],
  [
    "node",
    "use `explore`, which has the source, callers, callees and neighbouring files",
  ],
  [
    "snippet",
    "use `codemap show <name> --source`, or the tool `show` with `source: true`",
  ],
  ["symbols", "use `show`, which gives the same rows"],
  ["validate", NO_VALIDATE],
  ["with_fts", USE_SEARCH],
]);

export const REMOVED_TABLE_HINTS: ReadonlyMap<string, string> = new Map([
  ["evented_calls", "Codemap no longer guesses calls through event names"],
  [
    "file_churn_ingest",
    "the rows of the setting `churn.file` are in `file_churn`",
  ],
  ["jsdoc_tags", "read the tags in `symbols.doc_comment`"],
  [
    "source_fts",
    'the table `hits` has every line with a text: `codemap query --text <text> "SELECT * FROM hits"`',
  ],
  [
    "unresolved_calls",
    "use `SELECT * FROM calls WHERE callee_resolution_kind = 'unresolved' AND is_method_call = 0`",
  ],
]);

export const REMOVED_COLUMN_HINTS: ReadonlyMap<string, string> = new Map([
  [
    "symbols.type_name",
    '`value_type` has the type as JSON: `"Repo"` for `x: Repo`, `["Repo","new"]` for `new Repo()`, `["db",".Repo","new"]` for `new db.Repo()`. For a function it is what the function returns',
  ],
]);

export const REMOVED_SETTING_REASONS: ReadonlyMap<string, string> = new Map([
  [
    "fts5",
    "`codemap search <text>` finds a text in the files as they are now, so the index no longer stores them",
  ],
  [
    "synthesis",
    "Codemap no longer guesses calls, because no command and no recipe used them",
  ],
]);

export function removedMessage(name: string): string | undefined {
  const instead = REMOVED_NAMES.get(name);
  return instead && `"${name}" was removed: ${instead}.`;
}

export function renamedMessage(
  renamed: ReadonlyMap<string, string>,
  old: string,
): string | undefined {
  const now = renamed.get(old);
  return now && `"${old}" is now called "${now}".`;
}
