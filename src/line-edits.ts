/**
 * Within-line edit resolution shared by the two surfaces that mutate a single
 * source line: the apply executor (`application/apply-engine.ts`) and the
 * read-only diff preview (`application/output-formatters.ts`). Both must agree
 * on which occurrence a row rewrites, otherwise the preview lies about what
 * `apply` is going to write.
 */

export interface LineEdit {
  before_pattern: string;
  after_pattern: string;
  column_start?: number;
}

export interface LineEditClaim {
  column_start: number;
  column_end: number;
  after_pattern: string;
}

export type LineEditClaimResult =
  | { kind: "claimed"; claim: LineEditClaim }
  | { kind: "not-found" }
  | { kind: "already-claimed" };

export function orderForClaim<T>(
  rows: readonly T[],
  columnStart: (row: T) => number | undefined,
): T[] {
  const rank = (row: T) => (columnStart(row) === undefined ? 1 : 0);
  return [...rows].sort((a, b) => rank(a) - rank(b));
}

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
      return { kind: "not-found" };
    }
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
