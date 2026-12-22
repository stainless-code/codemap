import { describe, expect, it } from "bun:test";

import {
  applyLineClaims,
  claimLineEdit,
  occurrenceColumns,
} from "./line-edits";
import type { LineEditClaim } from "./line-edits";

function claim(
  line: string,
  before: string,
  after: string,
  claims: LineEditClaim[] = [],
  column?: number,
) {
  return claimLineEdit(
    line,
    { before_pattern: before, after_pattern: after, column_start: column },
    claims,
  );
}

describe("claimLineEdit", () => {
  it("claims the leftmost occurrence on a fresh line", () => {
    const outcome = claim("const foo = 1;", "foo", "bar");
    expect(outcome).toEqual({
      kind: "claimed",
      claim: { column_start: 6, column_end: 9, after_pattern: "bar" },
    });
  });

  it("claims the next unclaimed occurrence when the leftmost is taken", () => {
    const claims: LineEditClaim[] = [
      { column_start: 6, column_end: 9, after_pattern: "bar" },
    ];
    const outcome = claim("const foo = foo();", "foo", "bar", claims);
    expect(outcome).toEqual({
      kind: "claimed",
      claim: { column_start: 12, column_end: 15, after_pattern: "bar" },
    });
  });

  it("reports not-found when the pattern is absent from the line", () => {
    expect(claim("const bar = 1;", "foo", "baz")).toEqual({
      kind: "not-found",
    });
  });

  it("reports already-claimed when every occurrence is taken", () => {
    const claims: LineEditClaim[] = [
      { column_start: 6, column_end: 9, after_pattern: "bar" },
    ];
    expect(claim("const foo = 1;", "foo", "bar", claims)).toEqual({
      kind: "already-claimed",
    });
  });

  it("honours an explicit column_start", () => {
    const outcome = claim("a.fn() + b.fn();", "fn", "next", [], 11);
    expect(outcome).toEqual({
      kind: "claimed",
      claim: { column_start: 11, column_end: 13, after_pattern: "next" },
    });
  });

  it("conflicts when the explicit column no longer holds the pattern", () => {
    // R1: a row with column_start claims only at that exact column. A stale
    // column is `line content drifted`, never a scan to another occurrence —
    // the scan would edit a different occurrence (wrong edit > no edit).
    const outcome = claim("a.fn() + b.fn();", "fn", "next", [], 4);
    expect(outcome).toEqual({ kind: "not-found" });
  });

  it("conflicts on a stale column even when another occurrence exists", () => {
    // `bar(); bar()` → `baz(); bar()`: a row for column 0 must not silently
    // rename the second call.
    expect(claim("baz(); bar();", "bar", "qux", [], 0)).toEqual({
      kind: "not-found",
    });
  });

  it("reports not-found when neither the hint nor the pattern match", () => {
    expect(claim("const bar = 1;", "fn", "next", [], 4)).toEqual({
      kind: "not-found",
    });
  });

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "refuses a present but invalid column_start (%p) instead of scanning",
    (column) => {
      expect(claim("a.fn() + b.fn();", "fn", "next", [], column)).toEqual({
        kind: "not-found",
      });
    },
  );

  it("reports already-claimed when the explicit column is already edited", () => {
    const claims: LineEditClaim[] = [
      { column_start: 2, column_end: 4, after_pattern: "next" },
    ];
    expect(claim("a.fn() + b.fn();", "fn", "next", claims, 2)).toEqual({
      kind: "already-claimed",
    });
  });

  it("refuses a span that overlaps an earlier claim from a different pattern", () => {
    // `foo` at 0..3 vs `oo` at 1..3 — truly overlapping, not a duplicate row.
    const claims: LineEditClaim[] = [
      { column_start: 0, column_end: 3, after_pattern: "bar" },
    ];
    expect(claim("foo", "oo", "p", claims)).toEqual({
      kind: "already-claimed",
    });
  });

  it("treats an empty before_pattern as not-found (never matches anywhere)", () => {
    expect(claim("const foo = 1;", "", "x")).toEqual({ kind: "not-found" });
  });

  // Reviewer finding 1: every candidate start must be searched, so an
  // occurrence that overlaps an earlier exact occurrence can still win.
  it("finds overlapping start columns of the pattern", () => {
    expect(occurrenceColumns("ababa", "aba")).toEqual([0, 2]);
  });

  it("claims a later overlapping start when the leftmost candidate is taken", () => {
    const claims: LineEditClaim[] = [];
    expect(claim("ababa", "a", "x", claims)).toEqual({
      kind: "claimed",
      claim: { column_start: 0, column_end: 1, after_pattern: "x" },
    });
    expect(claim("ababa", "aba", "Y", claims)).toEqual({
      kind: "claimed",
      claim: { column_start: 2, column_end: 5, after_pattern: "Y" },
    });
  });

  it("still rejects every overlapping candidate span when all are taken", () => {
    const claims: LineEditClaim[] = [
      { column_start: 0, column_end: 3, after_pattern: "x" },
    ];
    expect(claim("ababa", "aba", "Y", claims)).toEqual({
      kind: "already-claimed",
    });
  });

  // Reviewer finding 3 (was refuted): a successful claim is pushed onto the
  // caller's claims array, so the next row on the same line sees it.
  it("adds the winning claim to the caller's claims array", () => {
    const claims: LineEditClaim[] = [];
    expect(claim("foo foo", "foo", "x", claims)).toEqual({
      kind: "claimed",
      claim: { column_start: 0, column_end: 3, after_pattern: "x" },
    });
    expect(claim("foo foo", "foo", "y", claims)).toEqual({
      kind: "claimed",
      claim: { column_start: 4, column_end: 7, after_pattern: "y" },
    });
    expect(claims).toEqual([
      { column_start: 0, column_end: 3, after_pattern: "x" },
      { column_start: 4, column_end: 7, after_pattern: "y" },
    ]);
  });
});

describe("applyLineClaims", () => {
  it("renames two occurrences on one line right-to-left", () => {
    const line = "import { foo } from './m'; foo();";
    const claims: LineEditClaim[] = [
      { column_start: 9, column_end: 12, after_pattern: "barbar" },
      { column_start: 27, column_end: 30, after_pattern: "barbar" },
    ];
    expect(applyLineClaims(line, claims)).toBe(
      "import { barbar } from './m'; barbar();",
    );
  });

  it("rewrites left-to-right without shifting earlier offsets", () => {
    const line = "aa bb aa";
    const claims: LineEditClaim[] = [
      { column_start: 0, column_end: 2, after_pattern: "X" },
      { column_start: 6, column_end: 8, after_pattern: "LONGER" },
    ];
    expect(applyLineClaims(line, claims)).toBe("X bb LONGER");
  });

  it("round-trips a line with no claims", () => {
    expect(applyLineClaims("const foo = 1;", [])).toBe("const foo = 1;");
  });

  it("keeps deletion rows (empty after_pattern) exact", () => {
    const line = "// FIXME(team): comment";
    const claims: LineEditClaim[] = [
      { column_start: 3, column_end: 16, after_pattern: "" },
    ];
    expect(applyLineClaims(line, claims)).toBe("// comment");
  });
});
