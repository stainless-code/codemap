import type { CodemapDatabase } from "../db";

/** Default char budget for trace/explore/node snippet payloads (plan L.3). */
export const DEFAULT_OUTPUT_CHAR_BUDGET = 15_000;

/** Default row cap for explore before `truncation.rows` (structural payload guard). */
export const DEFAULT_EXPLORE_ROW_LIMIT = 500;

export interface OutputBudget {
  snippet_char_budget: number;
  explore_row_limit: number;
}

/**
 * Scale trace/explore/node snippet and row caps from indexed file count — same
 * tier boundaries as {@link resolveContextBudget} in context-engine.
 */
export function resolveOutputBudget(fileCount: number): OutputBudget {
  if (fileCount <= 500) {
    return {
      snippet_char_budget: DEFAULT_OUTPUT_CHAR_BUDGET,
      explore_row_limit: DEFAULT_EXPLORE_ROW_LIMIT,
    };
  }
  if (fileCount <= 5000) {
    return {
      snippet_char_budget: 10_000,
      explore_row_limit: 250,
    };
  }
  return {
    snippet_char_budget: 6_000,
    explore_row_limit: 125,
  };
}

export function readIndexedFileCount(db: CodemapDatabase): number {
  const row = db.query("SELECT COUNT(*) AS n FROM files").get() as {
    n: number;
  };
  return row.n;
}

/** Resolve snippet + explore caps with one indexed file count read. */
export function resolveEffectiveOutputBudget(
  db: CodemapDatabase,
  opts?: { budgetChars?: number; rowLimit?: number },
): OutputBudget {
  const adaptive = resolveOutputBudget(readIndexedFileCount(db));
  return {
    snippet_char_budget: opts?.budgetChars ?? adaptive.snippet_char_budget,
    explore_row_limit: opts?.rowLimit ?? adaptive.explore_row_limit,
  };
}

/** Explicit `budget_chars` wins; otherwise adaptive cap from indexed file count. */
export function resolveEffectiveSnippetBudget(
  db: CodemapDatabase,
  budgetChars?: number,
): number {
  if (budgetChars !== undefined) return budgetChars;
  return resolveOutputBudget(readIndexedFileCount(db)).snippet_char_budget;
}

export interface SourceCharBudgetResult<
  T extends { source?: string | undefined },
> {
  items: (T & { source_truncated?: boolean })[];
  truncated: boolean;
}

/** Keep items in order until cumulative `source` length exceeds `budget`. */
export function applySourceCharBudget<
  T extends { source?: string | undefined },
>(items: T[], budget: number): SourceCharBudgetResult<T> {
  if (budget <= 0) return { items: [], truncated: items.length > 0 };
  let used = 0;
  const out: T[] = [];
  for (const item of items) {
    const len = item.source?.length ?? 0;
    if (used + len > budget) {
      if (out.length === 0 && item.source !== undefined) {
        let end = Math.floor(budget);
        const before = item.source.charCodeAt(end - 1);
        const after = item.source.charCodeAt(end);
        if (
          before >= 0xd800 &&
          before <= 0xdbff &&
          after >= 0xdc00 &&
          after <= 0xdfff
        )
          end--;
        out.push({
          ...item,
          source: item.source.slice(0, end),
          source_truncated: true,
        });
      }
      return { items: out, truncated: true };
    }
    out.push(item);
    used += len;
  }
  return { items: out, truncated: false };
}
