import { describe, expect, it } from "bun:test";

import { extractFileData } from "../parser";

const parse = (source: string) => extractFileData("/proj/x.ts", source, "x.ts");

describe("function parameters", () => {
  it("keep their type as written, without comments", () => {
    const { functionParams } = parse(
      "function f(a: /* x */ (b: number /* y */) =>\n  void, c = 1) {}",
    );
    expect(
      functionParams.map((row) => [row.name, row.type_text, row.default_text]),
    ).toEqual([
      ["a", "(b: number  ) => void", null],
      ["c", null, "1"],
    ]);
  });

  it("take the doc comment before their decorator", () => {
    const { symbols } = parse(
      "class A { constructor(/** The store. */ @Inject(S) store: S) {} }",
    );
    const param = symbols.find(({ name }) => name === "store");
    expect(param?.doc_comment).toBe("The store.");
  });

  it("have the type of their default, also as parameter properties", () => {
    const { symbols } = parse(
      "class A { constructor(private a = new Store(), b = new Log()) {} }",
    );
    expect(
      symbols
        .filter(({ kind }) => kind === "param")
        .map(({ name, value_type }) => [name, value_type]),
    ).toEqual([
      ["a", ["Store", "new"]],
      ["b", ["Log", "new"]],
    ]);
  });

  it("of an unnamed class do not count for the class around it", () => {
    const { functionParams } = parse(
      "class Outer { make() { return class { constructor(private id: string) {} }; } }",
    );
    expect(functionParams.map((row) => [row.name, row.owner_name])).toEqual([
      ["id", "constructor"],
    ]);
  });
});
