import { describe, expect, it } from "bun:test";

import { parseSync, Visitor } from "oxc-parser";

import { extractFileData } from "../parser";
import { stringifyTypeNode } from "./type-stringify";

describe("stringifyTypeNode TSTypeQuery", () => {
  it("stringifies qualified typeof names", () => {
    const program = parseSync("x.ts", "type T = typeof A.B.C;").program;
    const results: string[] = [];
    new Visitor({
      TSTypeQuery(node) {
        const value = stringifyTypeNode(node);
        if (value) results.push(value);
      },
    }).visit(program);
    expect(results).toEqual(["typeof A.B.C"]);
  });
});

it("names the one type that can be left when a value may be missing", () => {
  const src = `class C {
  a: Store | null | undefined;
  b: Store<string>;
  c: Store | Other;
}`;
  const { symbols } = extractFileData("/proj/x.ts", src, "x.ts");
  expect(
    symbols
      .filter(({ kind }) => kind === "property")
      .map(({ name, value_type }) => [name, value_type]),
  ).toEqual([
    ["a", "Store"],
    ["b", "Store"],
    ["c", undefined],
  ]);
});
