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

export function renamedMessage(
  renamed: ReadonlyMap<string, string>,
  old: string,
): string | undefined {
  const now = renamed.get(old);
  return now && `"${old}" is now called "${now}".`;
}
