import { describe, expect, it } from "bun:test";

import { parseSync, Visitor } from "oxc-parser";

import { stringifyTypeNode } from "./type-stringify";

describe("stringifyTypeNode TSTypeQuery", () => {
  it("stringifies qualified typeof names", () => {
    const program = parseSync("x.ts", "type T = typeof A.B;").program;
    const results: string[] = [];
    new Visitor({
      TSTypeQuery(node) {
        const value = stringifyTypeNode(node);
        if (value) results.push(value);
      },
    }).visit(program);
    expect(results).toEqual(["typeof A.B"]);
  });
});
