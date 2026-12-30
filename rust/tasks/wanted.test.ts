import { expect, test } from "bun:test";

import { differencesOf, explain, show } from "./wanted";

const symbol = (more: object) => ({
  file_path: "a.ts",
  name: "a",
  kind: "function",
  line_start: 1,
  name_column_start: 0,
  signature: "a()",
  value: null,
  ...more,
});

const LONGER = {
  name: "Longer",
  columns: {
    "symbols.signature": (before: unknown, after: unknown) =>
      String(after).startsWith(String(before)),
  },
};

test("a changed row is one difference, not two", () => {
  const found = differencesOf(
    "symbols",
    [symbol({}), symbol({ line_start: 2 }), symbol({ name: "gone" })],
    [symbol({ signature: "a(): b" }), symbol({ line_start: 2 })],
  );
  expect(found).toHaveLength(2);
  expect(show(found[0]!)).toBe(
    '~ a.ts a function 1 0\n    signature: "a()" -> "a(): b"',
  );
  expect(found[1]!.after).toBeUndefined();
});

test("a row that is gone may still have a twin", () => {
  const found = (name: string) =>
    differencesOf(
      "symbols",
      [symbol({}), symbol({ signature: "x" }), symbol({ name })],
      [symbol({})],
    ).map(({ before, hasTwin }) => [before!.name, hasTwin]);
  expect(found("b")).toEqual([
    ["a", true],
    ["b", false],
  ]);
});

test("equal rows are counted", () => {
  const rows = [{ name: "a" }, { name: "a" }];
  expect(differencesOf("any", rows, rows)).toEqual([]);
  expect(differencesOf("any", rows, [rows[0]!])).toHaveLength(1);
});

test("only a difference that is wanted as a whole counts as wanted", () => {
  const explained = (more: object) =>
    differencesOf("symbols", [symbol({})], [symbol(more)]).map((found) =>
      explain(found, [LONGER]),
    );
  expect(explained({ signature: "a(): b" })).toEqual([["Longer"]]);
  expect(explained({ signature: "b" })).toEqual([undefined]);
  expect(explained({ signature: "a(): b", value: "1" })).toEqual([undefined]);
  expect(explained({ line_start: 3 })).toEqual([undefined, undefined]);
});
