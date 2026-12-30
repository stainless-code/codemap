import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { resolveCodemapConfig } from "../config";
import type { CodemapDatabase } from "../db";
import { configureResolver } from "../resolver";
import { initCodemap } from "../runtime";
import { openCodemapDatabase } from "../sqlite-db";
import { indexRows } from "../test-helpers/index-rows";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";
import { tempDirs } from "../test-helpers/temp-dirs";
import { findImpact } from "./impact-answer";
import type { ImpactResult } from "./impact-answer";
import { getQueryRecipeSql } from "./query-recipes";
import { runCodemapIndex } from "./run-index";
import { readUserSql } from "./user-sql";

installCodemapTestTeardown();
const makeFolder = tempDirs();

type Files = Record<string, string>;

const API = "export const api = { save() {} };";
const USE = 'import { api } from "./lib";\nfunction user() { api.save(); }';

const lib = (text: string): Files => ({ "lib.ts": text, "use.ts": USE });
const caller = (text: string): Files => ({ "lib.ts": API, "use.ts": text });
const third = (text: string): Files => ({
  ...lib(API),
  "third.ts": `import { api } from "./lib";\ndeclare const x: any, key: string;\n${text}`,
});

const CERTAIN: Record<string, Files> = {
  "a method": lib(API),
  "an arrow function": lib("export const api = { save: () => 1 };"),
  "a function": lib("export const api = { save: function () {} };"),
  "a name in quotes": lib('export const api = { "save"() {} };'),
  "as const": lib("export const api = { save() {} } as const;"),
  satisfies: lib(
    "interface Api { load(): void }\nexport const api = { save() {} } satisfies Partial<Api>;",
  ),
  "a written object type": lib(
    "export const api: { save(): void } = { save() {} };",
  ),
  "Object.freeze": lib("export const api = Object.freeze({ save() {} });"),
  "data next to it": lib(
    'export const api = { size: 60 * 1000, off: -1, name: "a", tags: ["b", { c: null }], none: undefined, save() {} };',
  ),
  "`this` that only reads": lib(
    "export const api = { size: 1, save() {}, both() { return this.size + this.load(); }, load() {} };",
  ),
  "`this` of a class inside": lib(
    "export const api = { save() { return class { save = 1; constructor(x) { this.save = x; Object.assign(this, x); } }; } };",
  ),
  "an export below": lib("const api = { save() {} };\nexport { api };"),
  "another imported name": caller(
    'import { api as other } from "./lib";\nfunction user() { other.save(); }',
  ),
  "a re-export with another name": {
    "lib.ts": API,
    "index.ts": 'export { api as store } from "./lib";',
    "use.ts":
      'import { store } from "./index";\nfunction user() { store.save(); }',
  },
  "export *": {
    "lib.ts": API,
    "index.ts": 'export * from "./lib";',
    "use.ts": 'import { api } from "./index";\nfunction user() { api.save(); }',
  },
  "export * as": {
    "lib.ts": API,
    "index.ts": 'export * as ns from "./lib";',
    "use.ts":
      'import { ns } from "./index";\nfunction user() { ns.api.save(); }',
  },
  "a namespace import": caller(
    'import * as all from "./lib";\nfunction user() { all.api.save(); }',
  ),
  "a default export": {
    "lib.ts": "const api = { save() {} };\nexport default api;",
    "use.ts": 'import main from "./lib";\nfunction user() { main.save(); }',
  },
  "a key in brackets": caller(USE.replace(".save", '["save"]')),
  "optional chaining": caller(USE.replace(".save", "?.save")),
  "an optional call": caller(USE.replace("save()", "save?.()")),
  "a key in brackets behind a namespace import": caller(
    'import * as all from "./lib";\nfunction user() { all.api["save"](); }',
  ),
  "a namespace import with a call on the next lines": caller(
    'import * as all from "./lib";\nfunction user() { all.api\n  .save(); }',
  ),
  "an object in the object with a call on the next lines": {
    "lib.ts": "export const api = { files: { save() {} } };",
    "use.ts":
      'import { api } from "./lib";\nfunction user() { api.files\n  .save(); }',
  },
  "`!`": caller(USE.replace("api.", "api!.")),
  "a call on the next line": caller(USE.replace("api.", "api\n  .")),
  "the same file": {
    "lib.ts": `${API}\nfunction user() { api.save(); }`,
  },
  "a const without export": {
    "lib.ts": "const api = { save() {} };\nfunction user() { api.save(); }",
  },
  "an object in the object": {
    "lib.ts": "export const api = { files: { save() {} } };",
    "use.ts":
      'import { api } from "./lib";\nfunction user() { api.files.save(); }',
  },
  "uses that change nothing": third(
    'typeof api; Object.keys(api); "save" in api;\ntype Api = typeof api;\nexport { api as again };',
  ),
  "a parameter with the same name elsewhere": third(
    "function f(api) { api.save = x; register(api); }",
  ),
};

const DOUBTFUL: Record<string, Files> = {
  let: lib("export let api = { save() {} };"),
  var: lib("export var api = { save() {} };"),
  "a write in the same file": lib(`${API}\napi.save = () => {};`),
  "a write from another file": third("api.save = x;"),
  "a write with `||=`": third("api.save ||= x;"),
  "a write with a key in brackets": third('api["save"] = x;'),
  "a write with an unknown key": third("api[key] = x;"),
  "a write through a cast": third("(api as any).save = x;"),
  "a write on the next line": third("api\n  .save = x;"),
  "a write through destructuring": third("({ save: api.save } = x);"),
  "a write through a namespace import": {
    ...lib(API),
    "third.ts": 'import * as all from "./lib";\nall.api.save = x;',
  },
  delete: third("delete api.save;"),
  "Object.assign": third("Object.assign(api, x);"),
  "a spread behind": lib(
    "const later: any = {};\nexport const api = { save() {}, ...later };",
  ),
  "a key behind that isn't known": lib(
    "declare const key: string;\nexport const api = { save() {}, [key]: 1 };",
  ),
  "a second member with that name": lib(
    "export const api = { save() {}, save: 1 };",
  ),
  "a spread in front": lib(
    "const base = { load() {} };\nbase.load = function () { this.save = null; };\nexport const api = { ...base, save() {} };",
  ),
  "an export as default after an import": {
    ...lib(API),
    "index.ts": 'import { api } from "./lib";\nexport default api;',
    "third.ts": 'import api from "./index";\napi.save = null;',
  },
  "an export as default that a namespace import takes": {
    ...lib(API),
    "index.ts": 'import { api } from "./lib";\nexport default api;',
    "third.ts": 'import * as index from "./index";\nindex.default.save = null;',
  },
  "an export with another name after an import": {
    ...lib(API),
    "index.ts": 'import { api } from "./lib";\nexport { api as store };',
    "third.ts": 'import { store } from "./index";\nstore.save = null;',
  },
  "an export as another const": {
    ...lib(API),
    "index.ts": 'import { api } from "./lib";\nexport const store = api;',
    "third.ts": 'import { store } from "./index";\nstore.save = null;',
  },
  "module.exports": {
    ...lib(API),
    "index.js": 'const { api } = require("./lib");\nmodule.exports = api;',
    "third.js": 'require("./index").save = null;',
  },
  "`export =` after an import": {
    ...lib(API),
    "index.ts": 'import { api } from "./lib";\nexport = api;',
    "third.ts": 'import store = require("./index");\nstore.save = null;',
  },
  "a write through a namespace import and a key": {
    ...lib(API),
    "third.ts": 'import * as all from "./lib";\nall.api["save"] = null;',
  },
  "a write through a namespace import on the next lines": {
    ...lib(API),
    "third.ts": 'import * as all from "./lib";\nall.api\n  .save = null;',
  },
  ...Object.fromEntries(
    [
      "(function () { this.save = null; }) as () => void",
      "(function () { this.save = null; }) satisfies () => void",
      "<() => void>function () { this.save = null; }",
      "(function () { this.save = null; })!",
    ].map((reset) => [
      `a function in a type that writes the member: ${reset}`,
      lib(`export const api = { save() {}, reset: ${reset} };`),
    ]),
  ),
  "a function in a type in an inner object": {
    "lib.ts":
      "export const api = { files: { save() {}, reset: (function () { this.save = null; }) as () => void } as const };",
    "use.ts":
      'import { api } from "./lib";\nfunction user() { api.files.save(); }',
  },
  "a member called __proto__": lib(
    "export const api = { save() {}, __proto__: { load() {} } };",
  ),
  "a function from outside as a member": lib(
    "function reset() { this.save = null; }\nexport const api = { save() {}, reset };",
  ),
  "the result of a call as a member": lib(
    "export const api = { save() {}, reset: make() };",
  ),
  "an argument": third("register(api);"),
  "an array": third("x([api]);"),
  "an object": third("x({ api });"),
  "a return": third("function f() { return api; }"),
  "another const": third("const other = api;\nother.save = x;"),
  "a wrapped export": {
    "lib.ts": "const api = { save() {} };\nexport default wrap(api);",
    "use.ts": 'import api from "./lib";\nfunction user() { api.save(); }',
  },
  "an object that a function gets": lib(
    "export const api = create({ save() {} });",
  ),
  "a choice between two": lib(
    "export const api = x ? { save() {} } : { save: null };",
  ),
  "vi.spyOn": third('vi.spyOn(api, "save");'),
  "vi.mocked": third("vi.mocked(api).save.mockReturnValue(1);"),
  "`this` that writes the member": lib(
    "export const api = { save() {}, reset() { this.save = null; } };",
  ),
  "`super` that writes the member": lib(
    "export const api = { save() {}, reset() { super.save = null; } };",
  ),
  "`this` that writes another member": lib(
    "export const api = { size: 1, save() { this.size = 2; } };",
  ),
  "a write of another member": third(
    "api.load = function () { this.save = x; };",
  ),
  "a spy on another member": third('x.spyOn(api, "load");'),
  "a write of another member through a cast": third("(api as any).load = x;"),
  "`this` that is handed on": lib(
    "export const api = { save() {}, reset() { register(this); } };",
  ),
  "`this` with an unknown key": lib(
    "export const api = { save() {}, reset(key) { this[key] = null; } };",
  ),
  "the whole module": {
    ...lib(API),
    "third.ts": 'import * as all from "./lib";\nregister(all);',
  },
  "the parameter of a function": caller(
    'import { api } from "./lib";\nfunction user(api) { api.save(); }',
  ),
  "a second const in a block": {
    "lib.ts": `${API}\nif (x) {\n  const api = other();\n  api.save();\n}\nfunction user() { api.save(); }`,
  },
  "an object around it that is handed on": {
    "lib.ts": "export const api = { files: { save() {} } };",
    "use.ts":
      'import { api } from "./lib";\nfunction user() { api.files.save(); }\nregister(api.files);',
  },
  "an object around it that is replaced": {
    "lib.ts":
      "export const api = { files: { save() {} }, reset() { this.files = null; } };",
    "use.ts":
      'import { api } from "./lib";\nfunction user() { api.files.save(); }',
  },
  "an object around it that is written through `this`": {
    "lib.ts":
      "export const api = { files: { save() {} }, reset() { this.files.save = null; } };",
    "use.ts":
      'import { api } from "./lib";\nfunction user() { api.files.save(); }',
  },
  "a component that imports it": {
    ...lib(API),
    "App.vue":
      '<script setup>\nimport { api } from "./lib";\napi.save = null;\n</script>',
  },
  "an import that leads to no file": {
    "lib.ts": "export const lost = { save() {} };",
    "use.ts": 'import { lost } from "./lib";\nfunction user() { lost.save(); }',
    "third.ts": 'import { lost } from "@/gone/lib";\nlost.save = null;',
  },
};

const withNamedFunction = (files: Files): Files =>
  Object.fromEntries(
    Object.entries(files).map(([path, text]) => [
      path,
      /\{ save\(\) \{\}/.test(text)
        ? `function save() {}\n${text.replace("{ save() {}", "{ save")}`
        : text,
    ]),
  );

const pick = (cases: Record<string, Files>, titles: string[]) =>
  Object.fromEntries(
    titles.map((title) => [
      `${title}, by name`,
      withNamedFunction(cases[title]!),
    ]),
  );

const CERTAIN_BY_NAME: Record<string, Files> = {
  ...pick(CERTAIN, [
    "a method",
    "as const",
    "satisfies",
    "an export below",
    "another imported name",
    "a re-export with another name",
    "export *",
    "a default export",
    "a key in brackets",
    "optional chaining",
    "an optional call",
    "`!`",
    "a call on the next line",
    "the same file",
    "a const without export",
    "an object in the object",
    "uses that change nothing",
    "a parameter with the same name elsewhere",
  ]),
  "`save: save`": lib("function save() {}\nexport const api = { save: save };"),
  "let without a new value": {
    "lib.ts":
      "function save() {}\nlet api = { save };\nfunction user() { api.save(); }",
  },
  "a function from outside next to it": lib(
    "function save() {}\nfunction load() {}\nexport const api = { save, load };",
  ),
};

const DOUBTFUL_BY_NAME: Record<string, Files> = {
  ...pick(DOUBTFUL, [
    "a write in the same file",
    "a write from another file",
    "a write with `||=`",
    "a write with a key in brackets",
    "a write with an unknown key",
    "a write through a cast",
    "a write on the next line",
    "a write through destructuring",
    "a write through a namespace import",
    "delete",
    "Object.assign",
    "an export as default after an import",
    "an export as default that a namespace import takes",
    "an export with another name after an import",
    "an export as another const",
    "module.exports",
    "`export =` after an import",
    "a write through a namespace import and a key",
    "a write through a namespace import on the next lines",
    "an argument",
    "an array",
    "an object",
    "a return",
    "another const",
    "vi.spyOn",
    "vi.mocked",
    "`this` that writes the member",
    "`this` that is handed on",
    "the whole module",
    "an object around it that is handed on",
    "an object around it that is replaced",
    "an object around it that is written through `this`",
    "a component that imports it",
    "an import that leads to no file",
  ]),
  "a key that is a constant": {
    "lib.ts": "function save() {}\nexport const api = { save };",
    "use.ts":
      'import { api } from "./lib";\nconst key = "save";\nfunction user() { api[key](); }\napi.save = null;',
  },
  "a property with another name": {
    ...lib("function save() {}\nexport const api = { store: save };"),
    "use.ts":
      'import { api } from "./lib";\nfunction user() { api.store(); }\napi.store = null;',
  },
  "a property with another name that `this` writes": {
    "lib.ts":
      "function save() {}\nconst api = { store: save, reset() { this.store = null; } };\nfunction user() { api.store(); }",
  },
  "a new value of the variable": lib(
    "function save() {}\nlet api = { save };\napi = {};\nfunction user() { api.save(); }",
  ),
  "an object in a function": lib(
    "function save() {}\nfunction user() { const api = { save }; api.save = null; api.save(); }",
  ),
};

const cases = [CERTAIN, DOUBTFUL, CERTAIN_BY_NAME, DOUBTFUL_BY_NAME]
  .flatMap((each) => Object.entries(each))
  .map(([title, files]) => ({ title, files }))
  .map(({ title, files }, index) => ({ title, files, name: `save${index}` }));

const nameOf = (title: string): string =>
  cases.find((each) => each.title === title)!.name;

let root: string;
let db: CodemapDatabase;

const write = (path: string, text: string): void => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), `${text}\n`);
};

const startCodemap = (): void => {
  initCodemap(resolveCodemapConfig(root, {}));
  configureResolver(root, null);
};

async function indexProject(files: Files): Promise<void> {
  root = makeFolder("codemap-object-functions-");
  write("package.json", "{}");
  for (const [path, text] of Object.entries(files)) write(path, text);
  startCodemap();
  db = openCodemapDatabase(":memory:");
  await runCodemapIndex(db, { mode: "full", quiet: true });
}

const up = (
  target: string,
  options: Partial<Parameters<typeof findImpact>[1]> = {},
): ImpactResult =>
  findImpact(db, { target, direction: "up", root, ...options });

const callers = ({ matches }: ImpactResult): string[] =>
  matches.map(({ depth, edge, name }) => `${depth} ${edge} ${name}`);

const mayCall = ({ possible_calls }: ImpactResult): string[] =>
  (possible_calls?.places ?? []).map(
    ({ caller_name, callee_name }) => `${caller_name}: ${callee_name}`,
  );

describe("a call of a function in a const object", () => {
  beforeAll(async () => {
    await indexProject(
      Object.fromEntries(
        cases.flatMap(({ files, name }) =>
          Object.entries(files).map(([path, text]) => [
            `${name}/${path}`,
            text.replaceAll(/\bsave\b/g, name),
          ]),
        ),
      ),
    );
  });
  afterAll(() => db.close());

  it.each(Object.keys(CERTAIN))("is a direct call: %s", (title) => {
    const answer = up(nameOf(title));
    expect({ callers: callers(answer), mayCall: mayCall(answer) }).toEqual({
      callers: ["1 called_by user"],
      mayCall: [],
    });
    expect(answer.not_checked?.same_name).toBeUndefined();
  });

  it.each(Object.keys(CERTAIN_BY_NAME))("is a direct call: %s", (title) => {
    const answer = up(nameOf(title));
    const calls = callers(answer).filter((row) => row.includes("called_by"));
    expect({ calls, mayCall: mayCall(answer) }).toEqual({
      calls: ["1 called_by user"],
      mayCall: [],
    });
  });

  it.each(Object.keys({ ...DOUBTFUL, ...DOUBTFUL_BY_NAME }))(
    "may be one: %s",
    (title) => {
      const answer = up(nameOf(title));
      expect(
        callers(answer).filter((row) => row.includes("called_by")),
      ).toEqual([]);
      expect(mayCall(answer).join()).toMatch(/\buser: /);
    },
  );
});

describe("a function that an object names", () => {
  const LIB = {
    "lib.ts":
      "function inner() {}\nfunction save() { inner(); }\nexport const api = { save };",
    "use.ts": USE,
    "third.ts": "",
  };
  const answers = () => ({
    down: findImpact(db, {
      target: "user",
      direction: "down",
      root,
    }).matches.map(({ name }) => name),
    up: callers(up("inner")),
    path: readUserSql(db, getQueryRecipeSql("call-path")!, [
      "user",
      "inner",
      10,
      "calls",
    ]).length,
    uses: readUserSql(db, getQueryRecipeSql("find-symbol-references")!, [
      "save",
      "lib.ts",
      "use.ts",
      10,
    ]).length,
  });
  const update = async (text: string) => {
    write("third.ts", text);
    await runCodemapIndex(db, {
      mode: "files",
      files: ["third.ts"],
      quiet: true,
    });
  };

  it("has the same callers in every answer, before and after a write", async () => {
    await indexProject(LIB);
    const certain = {
      down: ["api.save", "inner"],
      up: ["1 called_by save", "2 called_by user"],
      path: 2,
      uses: 1,
    };
    expect(answers()).toEqual(certain);
    await update('import { api } from "./lib";\napi.save = null;');
    expect(answers()).toEqual({
      down: ["api.save"],
      up: ["1 called_by save"],
      path: 0,
      uses: 0,
    });
    await update("");
    expect(answers()).toEqual(certain);
    db.close();
  });
});

describe("behind a call of a function in a const object", () => {
  beforeAll(() =>
    indexProject({
      "lib.ts":
        "function write() {}\nexport const api = { save() { write(); }, close() {} };",
      "use.ts":
        'import { api } from "./lib";\n\nexport function user() { api.save(); }\nexport function twice() { api.save();\n  api.save(); }\nfunction shut(on) { api.close(); on(api.close); }',
      "page.ts": 'import { user } from "./use";\nfunction page() { user(); }',
      "typed.ts":
        'import type { Store } from "./stores";\nexport const store: Store = { load() {} };',
      "stores.ts": "export interface Store { load(): void }",
      "open.ts":
        'import { store } from "./typed";\nfunction open() { store.load(); }',
    }),
  );
  afterAll(() => db.close());

  it("the walk goes on from the callers", () => {
    expect(callers(up("write"))).toEqual([
      "1 called_by save",
      "2 called_by user",
      "2 called_by twice",
      "3 called_by page",
    ]);
  });

  const calls = ({ matches }: ImpactResult) =>
    matches
      .filter(({ depth }) => depth === 1)
      .map(({ name, call_lines }) => ({ name, call_lines }));

  it("each call of a caller is listed once", () => {
    const answer = up("save");
    expect(calls(answer)).toEqual([
      { name: "user", call_lines: [3] },
      { name: "twice", call_lines: [4, 5] },
    ]);
    expect(answer.answer).toStartWith(
      "`save` has 2 direct callers (3 calls) in 1 file. codemap knows of no missing one.",
    );
  });

  it("a function that is handed on is still a use", () => {
    const answer = up("close");
    expect(callers(answer)).toEqual(["1 called_by shut"]);
    expect(answer.not_checked?.same_name).toEqual([{ name: "close", uses: 1 }]);
  });

  it("the member of the interface and the function have the same caller", () => {
    const answer = up("load");
    expect(calls(answer)).toEqual([{ name: "open", call_lines: [2] }]);
    expect(answer.answer).toStartWith(
      "2 files define `load`: stores.ts (1 caller), typed.ts (1 caller).",
    );
    expect(mayCall(answer)).toEqual([]);
    expect(calls(up("load", { inPath: "typed.ts" }))).toEqual(calls(answer));
    expect(calls(up("Store.load"))).toEqual(calls(answer));
  });
});

it("counts none of 105 calls as a use that isn't checked", async () => {
  const users = Array.from(
    { length: 105 },
    (_, at) => `function user${at}() { api.save(); }`,
  );
  await indexProject({
    "lib.ts": API,
    "use.ts": ['import { api } from "./lib";', ...users].join("\n"),
  });
  const answer = up("save");
  db.close();
  expect(answer.answer).toStartWith(
    "`save` has 105 direct callers in 1 file. codemap knows of no missing one.",
  );
  expect(answer.not_checked).toBeUndefined();
});

describe("an object with the properties of an interface", () => {
  beforeAll(() =>
    indexProject({
      "type.ts":
        "export interface Store { size: number; load: () => void; save(): void }",
      "store.ts":
        'import type { Store } from "./type";\nexport const store: Store = { size: 1, load: () => {}, save() {} };',
      "use.ts": `import { store } from "./store";
export function open() { store.load(); }
export function close() { store.save(); return store.size; }
export function pass(on) { on(store.load); }`,
    }),
  );
  afterAll(() => db.close());

  const lines = (target: string, inPath?: string) =>
    up(target, inPath === undefined ? {} : { inPath }).matches.flatMap(
      ({ edge, by_name, file_path, line_start, call_lines }) =>
        (call_lines ?? [line_start]).map(
          (line) => `${edge}${by_name ? "?" : ""} ${file_path}:${line}`,
        ),
    );

  it.each([
    ["the function", "save", "store.ts", ["called_by use.ts:3"]],
    ["the method", "Store.save", undefined, ["called_by use.ts:3"]],
    ["both", "save", undefined, ["called_by use.ts:3"]],
    ["a property", "Store.size", undefined, ["used_by use.ts:3"]],
    [
      "a property that holds a function",
      "Store.load",
      undefined,
      ["called_by use.ts:2", "used_by use.ts:4", "used_by? store.ts:2"],
    ],
    ["the function behind it", "load", "store.ts", ["called_by use.ts:2"]],
    ["a name that is both", "load", undefined, ["called_by use.ts:2"]],
  ])("has each line once for %s", (_, target, inPath, expected) => {
    expect(lines(target, inPath)).toEqual(expected);
  });
});

describe("an updated index", () => {
  beforeAll(() =>
    indexProject({ ...lib(API), "third.ts": 'import { api } from "./lib";' }),
  );
  beforeEach(startCodemap);
  afterAll(() => db.close());

  const answerAfter = async (path: string, text: string | undefined) => {
    if (text === undefined) rmSync(join(root, path));
    else write(path, text);
    await runCodemapIndex(db, { mode: "files", files: [path], quiet: true });
    const rebuilt = openCodemapDatabase(":memory:");
    try {
      await runCodemapIndex(rebuilt, { mode: "full", quiet: true });
      expect(indexRows(db)).toEqual(indexRows(rebuilt));
      const answer = up("save");
      expect(answer).toEqual(
        findImpact(rebuilt, { target: "save", direction: "up", root }),
      );
      return { callers: callers(answer), mayCall: mayCall(answer) };
    } finally {
      rebuilt.close();
    }
  };

  const certain = { callers: ["1 called_by user"], mayCall: [] };
  const doubtful = { callers: [], mayCall: ["user: api.save"] };

  it.each([
    ["register(api) comes", "third.ts", "register(api);", doubtful],
    ["and goes", "third.ts", "", certain],
    ["api.save = x comes", "third.ts", "api.save = x;", doubtful],
    ["and goes with its file", "third.ts", undefined, certain],
  ])("says the same as a new one when %s", async (_, path, text, expected) => {
    const file =
      text === undefined ? text : `import { api } from "./lib";\n${text}`;
    expect(await answerAfter(path, file)).toEqual(expected);
  });

  it("follows a change of the object itself", async () => {
    expect(
      await answerAfter(
        "lib.ts",
        "export const api = { save() {}, ...later };",
      ),
    ).toEqual(doubtful);
    expect(await answerAfter("lib.ts", `\n${API}`)).toEqual(certain);
  });
});
