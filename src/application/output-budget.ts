import type { CodemapDatabase } from "../db";

/** Default char budget for trace/explore/node snippet payloads (plan L.3). */
export const DEFAULT_OUTPUT_CHAR_BUDGET = 15_000;

/** How much larger a whole explore/node answer may be than trace snippets. */
const ANSWER_TO_SNIPPET_RATIO = 3;

/** Default char budget for source snippets, tightened for large repos. */
export function resolveSnippetBudget(fileCount: number): number {
  if (fileCount <= 500) return DEFAULT_OUTPUT_CHAR_BUDGET;
  return fileCount <= 5000 ? 10_000 : 6_000;
}

export function readIndexedFileCount(db: CodemapDatabase): number {
  const row = db.query("SELECT COUNT(*) AS n FROM files").get() as {
    n: number;
  };
  return row.n;
}

/** Explicit `budget_chars` wins; otherwise adaptive cap from indexed file count. */
export function resolveEffectiveSnippetBudget(
  db: CodemapDatabase,
  budgetChars?: number,
): number {
  return budgetChars ?? resolveSnippetBudget(readIndexedFileCount(db));
}

/** Char budget for a whole `explore` / `node` answer: lists and source. */
export function resolveEffectiveAnswerBudget(
  db: CodemapDatabase,
  budgetChars?: number,
): number {
  return (
    budgetChars ??
    ANSWER_TO_SNIPPET_RATIO * resolveSnippetBudget(readIndexedFileCount(db))
  );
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

/** Items in order while their JSON fits, and always the first one. */
export function takeWithinBudget<T>(
  items: readonly T[],
  budget: number,
): { items: T[]; chars: number } {
  const taken: T[] = [];
  let chars = 0;
  for (const item of items) {
    const length = JSON.stringify(item).length + 1;
    if (taken.length > 0 && chars + length > budget) break;
    taken.push(item);
    chars += length;
  }
  return { items: taken, chars };
}
