import { describe, expect, it } from "bun:test";

import type { ReferenceRow } from "../db";
import { extractFileData } from "../parser";

describe("TypeScript reference lookup spaces", () => {
  it.each([
    ["interface extends", "interface X extends Root {}", [["Root", "type"]]],
    ["class implements", "class X implements Root {}", [["Root", "type"]]],
    [
      "qualified interface extends",
      "interface X extends Root.Middle.Leaf<Arg> {}",
      [
        ["Root", "type"],
        ["Middle", "member"],
        ["Leaf", "member"],
        ["Arg", "type"],
      ],
    ],
    [
      "qualified class implements",
      "class X implements Root.Middle.Leaf<Arg> {}",
      [
        ["Root", "type"],
        ["Middle", "member"],
        ["Leaf", "member"],
        ["Arg", "type"],
      ],
    ],
    [
      "type annotation",
      "const x: Root.Leaf = 0;",
      [
        ["Root", "type"],
        ["Leaf", "member"],
      ],
    ],
    [
      "type argument in an expression",
      "Root<Arg>();",
      [
        ["Root", "value"],
        ["Arg", "type"],
      ],
    ],
    [
      "class extends expression",
      "class X extends Root.Leaf<Arg>(Input) {}",
      [
        ["Root", "value"],
        ["Leaf", "member"],
        ["Arg", "type"],
        ["Input", "value"],
      ],
    ],
    ["bare type query operand", "type X = typeof Root;", [["Root", "value"]]],
    [
      "qualified type query operand and type argument",
      "type X = typeof Root.Middle.Leaf<Arg.Inner>;",
      [
        ["Root", "value"],
        ["Middle", "member"],
        ["Leaf", "member"],
        ["Arg", "type"],
        ["Inner", "member"],
      ],
    ],
    [
      // `typeof` names a value whoever the operand reaches, including the
      // qualifier of an `import()` type.
      "import qualifier in a type query",
      'type X = typeof import("pkg").Root<Arg>;',
      [
        ["Root", "value"],
        ["Arg", "type"],
      ],
    ],
    [
      "import qualifier in a type position",
      'type X = import("pkg").Root;',
      [["Root", "type"]],
    ],
    [
      "expression positions",
      "typeof Root.Leaf[Input];",
      [
        ["Root", "value"],
        ["Leaf", "member"],
        ["Input", "value"],
      ],
    ],
  ] satisfies [string, string, [string, ReferenceRow["kind"]][]][])(
    "classifies %s",
    (_label, source, expected) => {
      const { references } = extractFileData(
        "/proj/example.ts",
        source,
        "example.ts",
      );
      expect(
        references
          .filter((ref) => ref.is_write === 0)
          .sort((a, b) => a.column_start - b.column_start)
          .map((ref) => [ref.name, ref.kind]),
      ).toEqual(expected);
    },
  );
});

it("reads the name in a computed key, but not in a plain one", () => {
  const { references } = extractFileData(
    "/proj/x.ts",
    "f({ [computed]: 1, plain: 2 });",
    "x.ts",
  );
  expect(references.map(({ name }) => name)).toEqual(["f", "computed"]);
});
