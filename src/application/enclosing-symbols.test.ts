import { expect, test } from "bun:test";
import { join } from "node:path";

import { createTables } from "../db";
import type { CodemapDatabase } from "../db";
import { hashContent } from "../hash";
import { openCodemapDatabase } from "../sqlite-db";
import { tempDirs } from "../test-helpers/temp-dirs";
import { createSymbolLookup } from "./enclosing-symbols";

const tempDir = tempDirs();

function symbolAt(text: string, wanted: string, path = "src/a.tsx") {
  const lines = text.split("\n");
  const index = lines.findIndex((line) => line.includes(wanted));
  const line = { number: index + 1, text: lines[index]! };
  const find = createSymbolLookup("/project", undefined)(path, text);
  return find?.(line, line.text.indexOf(wanted));
}

function nameAt(text: string, wanted: string, path?: string) {
  const symbol = symbolAt(text, wanted, path);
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
    "in a function that is passed on",
    "function save() {\n  setTimeout(function later() {\n    HIT;\n  });\n}",
    ["later", "save"],
  ],
  [
    "in a function that is returned",
    "class Store {\n  save() {\n    return async function* later<T>() {\n      HIT;\n    };\n  }\n}",
    ["later", "Store.save"],
  ],
  [
    "in a function that a module exports",
    "module.exports = function save() {\n  HIT;\n};",
    ["save", null],
  ],
  [
    "in an arrow function inside a returned function",
    "function save() {\n  return function later() {\n    const write = () => {\n      HIT;\n    };\n  };\n}",
    ["write", "save > later"],
  ],
  [
    "in a function with its own name, held by a variable",
    "const save = function later() {\n  HIT;\n};",
    ["save", null],
  ],
  [
    "in a function with its own name, behind a call that gives it back",
    "export const Page = memo(function Inner() {\n  HIT;\n});",
    ["Page", null],
  ],
])("a hit %s", (_place, text, name) => {
  expect(nameAt(text, "HIT") ?? null).toEqual(name);
});

test("a hit in a test has the name of the test, not of the groups around it", () => {
  const text = `describe("store", () => {\n  it("saves", () => {\n    HIT;\n  });\n});`;
  expect(nameAt(text, "HIT", "src/a.test.ts")).toEqual(["saves", null]);
});

test("a function without an entry in the index comes with the entry around it", () => {
  const text = `class Store {
  save() {
    return function later() {
      ONE;
    };
  }
}
const client = create(async function load() {
  TWO;
});
app.get("/", function list() {
  THREE;
});`;
  expect(symbolAt(text, "ONE")).toEqual({
    name: "later",
    inside: "Store.save",
    kind: "function",
    line_start: 3,
    line_end: 5,
    indexed_as: {
      name: "save",
      inside: "Store",
      kind: "method",
      line_start: 2,
      line_end: 6,
    },
  });
  expect(symbolAt(text, "TWO")).toEqual({
    name: "load",
    inside: "client",
    kind: "function",
    line_start: 8,
    line_end: 10,
    indexed_as: {
      name: "client",
      inside: null,
      kind: "const",
      line_start: 8,
      line_end: 10,
    },
  });
  expect(symbolAt(text, "THREE")).toEqual({
    name: "list",
    inside: null,
    kind: "function",
    line_start: 11,
    line_end: 13,
    indexed_as: null,
  });
  expect(symbolAt(text, "save")).not.toHaveProperty("indexed_as");
});

test("a function that is passed on begins at its first word", () => {
  const text = `function start() {
  app.get("/users", async function list$(req) {
    return req;
  }, function
  failed() {
  });
}`;
  expect(nameAt(text, "/users")).toEqual(["start", null]);
  expect(nameAt(text, "async")).toEqual(["list$", "start"]);
  expect(nameAt(text, "}, function")).toEqual(["list$", "start"]);
  expect(nameAt(text, "failed")).toEqual(["failed", "start"]);
});

test("a function that is passed on ends at its brace", () => {
  const text = `function start() {
  trace(function run() {
    save();
  }, "after");
  each(function one() { INSIDE; }, "beside");
}`;
  expect(nameAt(text, '}, "after')).toEqual(["run", "start"]);
  expect(nameAt(text, "after")).toEqual(["start", null]);
  expect(nameAt(text, "INSIDE")).toEqual(["one", "start"]);
  expect(nameAt(text, "beside")).toEqual(["start", null]);
});

test("a declaration without a body is no function without an entry", () => {
  const text = `declare module "store" {
  export function save(HIT: string): void;
}
export function load(ALSO: string): void;`;
  expect(symbolAt(text, "HIT")).toMatchObject({ name: "store", inside: null });
  expect(symbolAt(text, "ALSO")).toBeNull();
});

test("the callback of a test has the name of the test, also when it has its own", () => {
  const text = `it("saves", async function saving() {\n  HIT;\n});`;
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

test("the name fits the text while another process updates the index", () => {
  const path = join(tempDir("codemap-enclosing-"), "index.db");
  const writer = openCodemapDatabase(path);
  createTables(writer);
  const texts = ["function before() {\n  HIT;\n}", "function after() {\n}"];
  const update = (text: string, name: string) =>
    writer.transaction(() => {
      writer.run("DELETE FROM files");
      writer.run(
        "INSERT INTO files (path, content_hash, size, line_count, language, last_modified, indexed_at) VALUES ('a.ts', ?, 1, 3, 'ts', 1, 1)",
        [hashContent(text)],
      );
      writer.run(
        "INSERT INTO symbols (file_path, name, kind, line_start, line_end, signature, body_line_count) VALUES ('a.ts', ?, 'function', 1, 3, '', 3)",
        [name],
      );
    })();
  update(texts[0]!, "before");

  const db = openCodemapDatabase(path, true);
  const updatedAfterFirstRead: CodemapDatabase = {
    ...db,
    query<T>(sql: string) {
      const { get, all } = db.query<T>(sql);
      return {
        all,
        get(...params: unknown[]) {
          const row = get(...params);
          update(texts[1]!, "after");
          return row;
        },
      };
    },
  };
  const find = createSymbolLookup("/project", updatedAfterFirstRead);
  const symbol = find("a.ts", texts[0]!)?.({ number: 2, text: "  HIT;" }, 2);
  db.close();
  writer.close();
  expect(symbol?.name).toBe("before");
});
