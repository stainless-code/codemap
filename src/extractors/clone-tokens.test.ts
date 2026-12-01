import { describe, expect, it } from "bun:test";

import { extractFileData } from "../parser";

function streamOf(source: string, relPath = "a.ts") {
  const data = extractFileData(relPath, source, relPath, {
    collectCloneTokens: true,
  });
  return data.cloneTokens!;
}

describe("clone token stream", () => {
  it("is absent unless the caller opts in", () => {
    const data = extractFileData("a.ts", "export const a = 1;\n", "a.ts");
    expect(data.cloneTokens).toBeUndefined();
  });

  it("keeps identifier names and literal values in strict mode", () => {
    const stream = streamOf("const width = 0x10;\nconst label = 'hello';\n");
    expect(stream.tokens).toEqual([
      "var:const",
      "id:width",
      "lit:n:0x10",
      "var:const",
      "id:label",
      "lit:s:hello",
    ]);
  });

  it("drops comments and whitespace but keeps operator and statement kinds", () => {
    const stream = streamOf(
      [
        "// a comment that must not become tokens",
        "export function pick(rows) {",
        "  if (rows.length > 0) {",
        "    return rows.filter((row) => row.total);",
        "  }",
        "  return [];",
        "}",
        "",
      ].join("\n"),
    );
    expect(stream.tokens).toEqual([
      "export",
      "fn",
      "id:pick",
      "id:rows",
      "if",
      "bin:>",
      "member",
      "id:rows",
      "id:length",
      "lit:n:0",
      "return",
      "call",
      "member",
      "id:rows",
      "id:filter",
      "fn:arrow",
      "id:row",
      "member",
      "id:row",
      "id:total",
      "return",
      "array",
    ]);
    expect(stream.tokens.some((token) => token.includes("comment"))).toBe(
      false,
    );
  });

  it("records the 1-based line of every token", () => {
    const stream = streamOf("const a = 1;\n\nconst b = 2;\n");
    expect(stream.lines).toEqual([1, 1, 1, 3, 3, 3]);
  });

  it("normalises template literals and regex literals", () => {
    const stream = streamOf(
      "const re = /ab+c/gi;\nconst tpl = `x ${re.source} y`;\n",
    );
    expect(stream.tokens).toEqual([
      "var:const",
      "id:re",
      "lit:re:ab+c/gi",
      "var:const",
      "id:tpl",
      "tpl:x ",
      "tpl: y",
      "member",
      "id:re",
      "id:source",
    ]);
  });
});
