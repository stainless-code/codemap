import { expect, test } from "bun:test";

import { createSymbolLookup } from "./enclosing-symbols";

function nameAt(text: string, wanted: string, path = "src/a.tsx") {
  const lines = text.split("\n");
  const index = lines.findIndex((line) => line.includes(wanted));
  const line = { number: index + 1, text: lines[index]! };
  const find = createSymbolLookup("/project", undefined)(path, text);
  const symbol = find?.(line, line.text.indexOf(wanted));
  return symbol && [symbol.name, symbol.inside];
}

test.each([
  ["in a function", "export function save() {\n  HIT;\n}", ["save", null]],
  [
    "in a method",
    "class Store {\n  save() {\n    HIT;\n  }\n}",
    ["save", "Store"],
  ],
  [
    "in an arrow function with a declared type, on a class",
    "class Store {\n  onChange: Handler = (event) => {\n    HIT;\n  };\n}",
    ["onChange", "Store"],
  ],
  [
    "in a function of an object that is passed to a call",
    "register({\n  read() {\n    HIT;\n  },\n});",
    ["read", null],
  ],
  [
    "in a callback without a name",
    "function save() {\n  items.map((item) => {\n    HIT;\n  });\n}",
    ["save", null],
  ],
  [
    "in a function inside a function",
    "function save() {\n  const write = () => {\n    HIT;\n  };\n}",
    ["write", "save"],
  ],
  [
    "three functions deep, in a class",
    "class A {\n  b() {\n    const c = () => {\n      function d() {\n        HIT;\n      }\n    };\n  }\n}",
    ["d", "A.b > c"],
  ],
  [
    "in a component behind a call",
    "export const Page = React.memo(() => {\n  return <a>HIT</a>;\n});",
    ["Page", null],
  ],
  ["in a type", "interface Props {\n  HIT: string;\n}", ["Props", null]],
  [
    "in a value of a module",
    "export const KEYS = {\n  theme: 'HIT',\n};",
    ["KEYS", null],
  ],
  [
    "in a value of a function",
    "function save() {\n  const KEYS = {\n    theme: 'HIT',\n  };\n}",
    ["save", null],
  ],
  ["before every function", "import { HIT } from 'a';\nfunction b() {}", null],
  [
    "in a doc comment above a function",
    "/**\n * HIT\n */\nexport function save() {\n}",
    null,
  ],
  [
    "in a method two objects deep",
    "const obj = {\n  nested: {\n    deepMethod() {\n      HIT;\n    },\n  },\n};",
    ["deepMethod", "obj"],
  ],
  [
    "in a method without a name in the index",
    "class Box {\n  *[Symbol.iterator]() {\n    HIT;\n  }\n}",
    ["Box", null],
  ],
  [
    "in a named callback, which the index doesn't know",
    "function save() {\n  setTimeout(function later() {\n    HIT;\n  });\n}",
    ["save", null],
  ],
])("a hit %s", (_place, text, name) => {
  expect(nameAt(text, "HIT") ?? null).toEqual(name);
});

test("a hit in a test has the name of the test, not of the groups around it", () => {
  const text = `describe("store", () => {\n  it("saves", () => {\n    HIT;\n  });\n});`;
  expect(nameAt(text, "HIT", "src/a.test.ts")).toEqual(["saves", null]);
});

test("of functions on one line it is the one that has begun at the hit", () => {
  const line =
    "function f() {\n  return { get: () => ONE, set: () => TWO };\n}";
  expect(nameAt(line, "ONE")).toEqual(["get", "f"]);
  expect(nameAt(line, "TWO")).toEqual(["set", "f"]);
  expect(nameAt(line, "return")).toEqual(["f", null]);
});

test("the words in front of a name belong to its function", () => {
  const text =
    "class A {\n  static async run() {\n  }\n}\nexport const go = () => {\n};";
  expect(nameAt(text, "static")).toEqual(["run", "A"]);
  expect(nameAt(text, "export")).toEqual(["go", null]);
});

test("a file with a syntax error has no answer, another language has no function", () => {
  expect(
    createSymbolLookup("/project", undefined)("a.ts", "function ( {"),
  ).toBeUndefined();
  const find = createSymbolLookup("/project", undefined)("a.css", ".a {}");
  expect(find?.({ number: 1, text: ".a {}" }, 0)).toBeNull();
});
