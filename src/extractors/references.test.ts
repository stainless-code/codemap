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

it.each<[string, string[]]>([
  ["const { stop: end } = job;", ["stop"]],
  ["({ stop: end } = job);", ["stop"]],
  ["for (const { stop: end = null } of jobs) end();", ["stop"]],
  ["function run({ job: { stop: end } }) {}", ["job", "stop"]],
  ['const { "stop": end, ["go"]: start } = job;', ["stop", "go"]],
  ["const { stop, [key]: other, ...rest } = job;", []],
  ['import * as job from "./job";\nconst { stop: end } = job;', []],
])(
  "reads the member that a pattern takes under a new name: %s",
  (code, keys) => {
    const lines = code.split("\n");
    expect(
      extractFileData("/x.ts", code, "x.ts")
        .references.filter(({ kind }) => kind === "member")
        .map((row) => [
          row.name,
          lines[row.line_start - 1]!.slice(row.column_start, row.column_end),
          row.is_write,
        ]),
    ).toEqual(keys.map((key) => [key, key, 0]));
  },
);

describe("a property in brackets", () => {
  const members = (code: string) =>
    extractFileData("/x.ts", code, "x.ts")
      .references.filter(({ kind }) => kind === "member")
      .map(({ name, column_start, column_end, is_write, ...row }) => [
        name,
        code.slice(column_start, column_end),
        is_write ? "write" : "read",
        ...(row.is_optional_member ? ["optional"] : []),
      ]);

  it.each<[string, string[][]]>([
    ['x["run"];', [["run", "run", "read"]]],
    ["x[`run`];", [["run", "run", "read"]]],
    ['x?.["run"];', [["run", "run", "read", "optional"]]],
    ['x["run"] = 1;', [["run", "run", "write"]]],
    [
      '({ a: x["run"] } = y);',
      [
        ["a", "a", "read"],
        ["run", "run", "write"],
      ],
    ],
    [
      'delete x["run"];',
      [
        ["run", "run", "read"],
        ["run", "run", "write"],
      ],
    ],
    ['x["a-b"];', [["a-b", "a-b", "read"]]],
    ['x["a.b"]; x["#run"]; x[""]; x["\\x61"]; x[0]; x[k]; x[`a${k}`];', []],
  ])("%s", (code, expected) => {
    expect(members(code)).toEqual(expected);
  });
});

describe("what the code takes out of an object in another way than x.name", () => {
  it.each<[string, string | undefined]>([
    ["const { a, b: c } = x;", '["a","b"]'],
    ['x["a"];', '["a"]'],
    ["x\n  .a;", '["a"]'],
    ["(x as any).a;", '["a"]'],
    ['spyOn(x, "a");', '["a"]'],
    ["type T = typeof x;", "[]"],
    ['typeof x === "object";', "[]"],
    ["Object.keys(x);", "[]"],
    ["for (const key in x) {}", "[]"],
    ['"a" in x;', "[]"],
    ["export { x as y };", "[]"],
    ["x.a;", undefined],
    ["x[key];", undefined],
    ["const { a, ...others } = x;", undefined],
    ["use(x);", undefined],
    ["use({ ...x });", undefined],
    ["Object.values(x);", undefined],
  ])("%s", (code, taken) => {
    const { references } = extractFileData("/x.ts", code, "x.ts");
    const [object] = references.filter(({ name }) => name === "x");
    expect(object?.taken_members).toBe(taken);
  });
});
