/**
 * Within-line edit resolution shared by the two surfaces that mutate a single
 * source line: the apply executor (`application/apply-engine.ts`) and the
 * read-only diff preview (`application/output-formatters.ts`). Both must agree
 * on which occurrence a row rewrites, otherwise the preview lies about what
 * `apply` is going to write.
 *
 * A row addresses `(file_path, line_start)` plus `before_pattern`; the column
 * is resolved here. Several rows may target the same line — each claims one
 * occurrence (leftmost unclaimed by default, or the exact occurrence when the
 * row carries `column_start`). A row with `column_start` claims only at that
 * exact column: if the line no longer holds the pattern there it is drift
 * (`not-found`), never a scan to another occurrence — a wrong edit is worse
 * than no edit. Claims are applied right-to-left so replacing a shorter
 * pattern with a longer one never shifts an offset that is still pending.
 *
 * Lives at `src/` (not under `cli/` or `application/`) because it is a pure
 * string utility with no dependency direction — same pattern as
 * `diff-rows.ts` / `git-changed.ts`.
 */

/** One row's within-line edit intent. */
export interface LineEdit {
  /** Literal text to rewrite; must be non-empty. */
  before_pattern: string;
  /** Replacement text; `""` is the deletion case. */
  after_pattern: string;
  /**
   * Optional explicit 0-based column of `before_pattern` on the line — the
   * exact occurrence this row addresses. When the text there is the pattern,
   * that occurrence is the one this row edits; when it is not (hand-built
   * index, shifted line), or when a present value is not a non-negative
   * integer, the row is `not-found` — it never falls back to another
   * occurrence on the line, even when the pattern appears elsewhere (a string
   * literal, a second call). Rows without `column_start` keep the
   * leftmost-unclaimed-occurrence rule.
   */
  column_start?: number;
}

/** One resolved (column-addressed) edit on a line. */
export interface LineEditClaim {
  /** 0-based column where `before_pattern` starts. */
  column_start: number;
  /** One-past-last column of `before_pattern`. */
  column_end: number;
  /** Replacement text spliced over `[column_start, column_end)`. */
  after_pattern: string;
}

/**
 * Outcome of {@link claimLineEdit}:
 * - `claimed` — the edit owns a column span.
 * - `not-found` — `before_pattern` is absent from the line, or the row carries
 *   a `column_start` where the line no longer holds the pattern: the row's
 *   line drifted. An explicit column never scans to another occurrence.
 * - `already-claimed` — the pattern is there but every candidate span is
 *   already owned by another row on this line, or the explicit column holds
 *   the pattern on a span another row owns. Callers surface this as a
 *   same-line conflict; it is never silently merged.
 */
export type LineEditClaimResult =
  | { kind: "claimed"; claim: LineEditClaim }
  | { kind: "not-found" }
  | { kind: "already-claimed" };

/**
 * Order rows for claiming: those carrying a `column_start` come before
 * unhinted ones (stable within each class), so an unhinted row takes a free
 * occurrence instead of stealing the span a hinted row addresses.
 */
export function orderForClaim<T>(
  rows: readonly T[],
  columnStart: (row: T) => number | undefined,
): T[] {
  const rank = (row: T) => (columnStart(row) === undefined ? 1 : 0);
  return [...rows].sort((a, b) => rank(a) - rank(b));
}

/**
 * Claim one occurrence of `edit.before_pattern` on `line`, given the spans
 * earlier rows already own. Pushes the winning claim onto `claims` so callers
 * can resolve several rows against one line in the order they resolve them
 * (see {@link orderForClaim}).
 */
export function claimLineEdit(
  line: string,
  edit: LineEdit,
  claims: LineEditClaim[],
): LineEditClaimResult {
  const { before_pattern: before, after_pattern: after } = edit;
  if (before.length === 0) return { kind: "not-found" };
  const column = edit.column_start;
  if (column !== undefined) {
    if (!Number.isInteger(column) || column < 0) {
      return { kind: "not-found" };
    }
    if (!line.startsWith(before, column)) {
      // An explicit column addresses only that exact column. A stale column
      // is drift — never a scan to another occurrence (a string literal, a
      // second call), which would silently edit the wrong occurrence.
      return { kind: "not-found" };
    }
    // The column holds: this is the occurrence the row addresses. A span
    // another row already owns is a real conflict (duplicate / overlapping
    // edit), never a reason to silently spread to the next occurrence.
    const span = { column_start: column, column_end: column + before.length };
    if (claims.some((c) => overlaps(c, span))) {
      return { kind: "already-claimed" };
    }
    const claim = { ...span, after_pattern: after };
    claims.push(claim);
    return { kind: "claimed", claim };
  }
  let sawCandidate = false;
  for (const start of occurrenceColumns(line, before)) {
    sawCandidate = true;
    const span = { column_start: start, column_end: start + before.length };
    if (claims.some((c) => overlaps(c, span))) continue;
    const claim = { ...span, after_pattern: after };
    claims.push(claim);
    return { kind: "claimed", claim };
  }
  return { kind: sawCandidate ? "already-claimed" : "not-found" };
}

/**
 * Apply every claim on one line. Claims are sorted right-to-left by column so
 * each splice leaves the offsets of the still-pending claims valid.
 */
export function applyLineClaims(
  line: string,
  claims: readonly LineEditClaim[],
): string {
  let out = line;
  const ordered = [...claims].sort((a, b) => b.column_start - a.column_start);
  for (const claim of ordered) {
    out =
      out.slice(0, claim.column_start) +
      claim.after_pattern +
      out.slice(claim.column_end);
  }
  return out;
}

/**
 * 0-based start columns of every occurrence of `needle`, including starts
 * that overlap an earlier occurrence (e.g. `aba` at columns 0 and 2 in
 * `ababa`). The search steps by one character so no candidate start is
 * skipped; {@link claimLineEdit} still rejects a candidate whose span
 * overlaps a span another row owns.
 */
export function occurrenceColumns(line: string, needle: string): number[] {
  if (needle.length === 0) return [];
  const columns: number[] = [];
  let idx = 0;
  while (true) {
    const pos = line.indexOf(needle, idx);
    if (pos === -1) break;
    columns.push(pos);
    idx = pos + 1;
  }
  return columns;
}

function overlaps(
  a: { column_start: number; column_end: number },
  b: { column_start: number; column_end: number },
): boolean {
  return a.column_start < b.column_end && b.column_start < a.column_end;
}
