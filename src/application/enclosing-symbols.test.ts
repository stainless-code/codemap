import { expect, test } from "bun:test";

import { createSymbolLookup } from "./enclosing-symbols";

function nameAt(text: string, wanted: string, path = "src/a.tsx") {
  const lines = text.split("\n");
  const index = lines.findIndex((line) => line.includes(wanted));
  const line = { number: index + 1, text: lines[index]! };
  const find = createSymbolLookup("/project", undefined)(path, text);
  return find?.(line, line.text.indexOf(wanted))?.full_name;
}

test.each([
  ["in a function", "export function save() {\n  HIT;\n}", "save"],
  ["in a method", "class Store {\n  save() {\n    HIT;\n  }\n}", "Store.save"],
  [
    "in an arrow function with a declared type, on a class",
    "class Store {\n  onChange: Handler = (event) => {\n    HIT;\n  };\n}",
    "Store.onChange",
  ],
  [
    "in a function of an object that is passed to a call",
    "register({\n  read() {\n    HIT;\n  },\n});",
    "read",
  ],
  [
    "in a callback without a name",
    "function save() {\n  items.map((item) => {\n    HIT;\n  });\n}",
    "save",
  ],
  [
    "in a function inside a function",
    "function save() {\n  const write = () => {\n    HIT;\n  };\n}",
    "save > write",
  ],
  [
    "in a component behind a call",
    "export const Page = React.memo(() => {\n  return <a>HIT</a>;\n});",
    "Page",
  ],
  ["in a type", "interface Props {\n  HIT: string;\n}", "Props"],
  [
    "in a value of a module",
    "export const KEYS = {\n  theme: 'HIT',\n};",
    "KEYS",
  ],
  [
    "in a value of a function",
    "function save() {\n  const KEYS = {\n    theme: 'HIT',\n  };\n}",
    "save",
  ],
  [
    "before every function",
    "import { HIT } from 'a';\nfunction b() {}",
    undefined,
  ],
  [
    "in a doc comment above a function",
    "/**\n * HIT\n */\nexport function save() {\n}",
    undefined,
  ],
])("a hit %s", (_place, text, name) => {
  expect(nameAt(text, "HIT")).toBe(name);
});

test("a hit in a test has the name of the test, not of the groups around it", () => {
  const text = `describe("store", () => {\n  it("saves", () => {\n    HIT;\n  });\n});`;
  expect(nameAt(text, "HIT", "src/a.test.ts")).toBe('it "saves"');
});

test("a long test name is cut", () => {
  const text = `it("${"a".repeat(70)}", () => {\n  HIT;\n});`;
  expect(nameAt(text, "HIT", "src/a.test.ts")).toBe(`it "${"a".repeat(60)}…"`);
});

test("of functions on one line it is the one that has begun at the hit", () => {
  const line =
    "function f() {\n  return { get: () => ONE, set: () => TWO };\n}";
  expect(nameAt(line, "ONE")).toBe("f > get");
  expect(nameAt(line, "TWO")).toBe("f > set");
  expect(nameAt(line, "return")).toBe("f");
});

test("the words in front of a name belong to its function", () => {
  const text =
    "class A {\n  static async run() {\n  }\n}\nexport const go = () => {\n};";
  expect(nameAt(text, "static")).toBe("A.run");
  expect(nameAt(text, "export")).toBe("go");
});

test("a file with a syntax error has no answer, another language has no function", () => {
  expect(
    createSymbolLookup("/project", undefined)("a.ts", "function ( {"),
  ).toBeUndefined();
  const find = createSymbolLookup("/project", undefined)("a.css", ".a {}");
  expect(find?.({ number: 1, text: ".a {}" }, 0)).toBeNull();
});
