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

export const REMOVED_TABLE_HINTS: ReadonlyMap<string, string> = new Map([
  ["evented_calls", "Codemap no longer guesses calls through event names"],
  ["jsdoc_tags", "read the tags in `symbols.doc_comment`"],
  [
    "unresolved_calls",
    "use `SELECT * FROM calls WHERE callee_resolution_kind = 'unresolved' AND is_method_call = 0`",
  ],
]);

export const REMOVED_SETTING_REASONS: ReadonlyMap<string, string> = new Map([
  [
    "synthesis",
    "Codemap no longer guesses calls, because no command and no recipe used them",
  ],
]);

export function renamedMessage(
  renamed: ReadonlyMap<string, string>,
  old: string,
): string | undefined {
  const now = renamed.get(old);
  return now && `"${old}" is now called "${now}".`;
}
