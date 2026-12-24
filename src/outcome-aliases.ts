/**
 * Shared by `src/cli/aliases.ts` and `context-engine` cli_entry_hints (keep in
 * sync).
 */
export const OUTCOME_ALIASES = Object.freeze({
  "exported-functions-without-callers": ["exported-functions-without-callers"],
  deprecated: ["deprecated-symbols"],
  boundaries: ["rule-violations", "--params", "kind=boundary"],
  "most-imported": ["fan-in"],
  "exports-by-coverage": ["exports-by-coverage"],
} as const satisfies Record<string, readonly [recipe: string, ...string[]]>);

export type OutcomeAlias = keyof typeof OUTCOME_ALIASES;
