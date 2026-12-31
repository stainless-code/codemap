import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { realpathSync, rmSync } from "node:fs";
import { join } from "node:path";

import {
  commitProjectFiles,
  gitRun,
  initGitRepository,
  writeProjectFiles,
} from "../test-helpers/git-repo";
import { tempDirs } from "../test-helpers/temp-dirs";

const CLI = join(import.meta.dir, "../index.ts");
const makeDir = tempDirs();

type Row = Record<string, unknown>;

function createProject(files: Record<string, string>) {
  const root = realpathSync(makeDir("codemap-module-objects-"));
  writeProjectFiles(root, files);
  return (...args: string[]) => {
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      [CLI, "--root", root, "query", "--json", ...args],
      { encoding: "utf8" },
    );
    expect(status, stderr || stdout).toBe(0);
    return {
      rows: JSON.parse(stdout) as Row[],
      messages: stderr,
      notice: stderr
        .split("\n")
        .find((line) => line.includes("hands on the whole module")),
    };
  };
}

const LIB =
  "export const a: any = 1;\nexport const b = 2;\nexport interface T { q: 1 }\n";
const X = 'import * as x from "./lib";\n';
const LOAD = 'await import("./lib")';

const only = (...names: string[]) =>
  ["a", "b", "T"].filter((name) => !names.includes(name));
const EVERY_VALUE = ["T"];
const NOTHING = ["a", "b", "T"];

const CASES: Record<
  string,
  [code: string | Record<string, string>, unused: string[]]
> = {
  "a member": [`${X}use(x.a);`, only("a")],
  "an optional member": [`${X}use(x?.a);`, only("a")],
  "a member on the next line": [`${X}x\n  .a();`, only("a")],
  "a component": [`${X}export const c = () => <x.a />;`, only("a")],
  "a type": [`${X}let v: x.T;`, only("T")],
  "a known key": [`${X}use(x["a"]);`, only("a")],
  "an unknown key": [`${X}use(x[key]);`, EVERY_VALUE],
  destructuring: [`${X}const { a } = x;`, only("a")],
  "destructuring with another name": [`${X}const { a: c } = x;`, only("a")],
  "destructuring with a rest": [`${X}const { a, ...rest } = x;`, EVERY_VALUE],
  "destructuring with an unknown key": [
    `${X}const { [key]: c } = x;`,
    EVERY_VALUE,
  ],
  "an argument": [`${X}use(x);`, EVERY_VALUE],
  "a spread": [`${X}use({ ...x });`, EVERY_VALUE],
  "another name": [`${X}const y = x;`, EVERY_VALUE],
  "a cast": [`${X}use((x as any).a);`, only("a")],
  "a non-null assertion": [`${X}use(x!.a);`, only("a")],
  "a value on the next line": [`${X}use(x\n  .a);`, only("a")],
  "a member of what a call returns": [`${X}use(f(x).a);`, EVERY_VALUE],
  "a member and the whole": [`${X}use(x.a ?? x);`, EVERY_VALUE],
  typeof: [`${X}let v: typeof x;`, EVERY_VALUE],
  "keyof typeof": [`${X}type K = keyof typeof x;`, EVERY_VALUE],
  "a spy": [`${X}vi.spyOn(x, "a");`, only("a")],
  "a spy with an unknown key": [`${X}vi.spyOn(x, key);`, EVERY_VALUE],
  "a mocked member": [`${X}vi.mocked(x).a = 1;`, only("a")],
  "a mocked member with an unknown key": [
    `${X}vi.mocked(x)[key] = 1;`,
    EVERY_VALUE,
  ],
  "a literal of the type": [
    `${X}const m = { a: 1 } as Partial<typeof x>;`,
    only("a"),
  ],
  "a literal that satisfies the type": [
    `${X}const m = { a: 1 } satisfies typeof x;`,
    only("a"),
  ],
  "a literal with a spread": [
    `${X}const m = { ...y, a: 1 } as typeof x;`,
    EVERY_VALUE,
  ],
  "a parameter with the same name": [`${X}function f(x) { use(x); }`, NOTHING],
  "no use": [X, NOTHING],
  "an export without an importer": [`${X}export { x };`, NOTHING],
  "an export with an importer": [
    {
      "c.ts": `${X}export { x as y };`,
      "d.ts": 'import { y } from "./c";\nuse(y.a);',
    },
    only("a"),
  ],
  "a default export that is handed on": [
    {
      "c.ts": `${X}export default x;`,
      "d.ts": 'import z from "./c";\nuse(z);',
    },
    EVERY_VALUE,
  ],
  "export * as": [
    {
      "c.ts": 'export * as x from "./lib";',
      "d.ts": 'import * as c from "./c";\nuse(c.x.a);',
    },
    only("a"),
  ],
  "export * as, behind another barrel": [
    {
      "c.ts": 'export * as x from "./lib";',
      "d.ts": 'export * from "./c";',
      "e.ts": 'import { x } from "./d";\nuse(x.a);',
    },
    only("a"),
  ],
  "export * as in an object that is handed on": [
    {
      "c.ts": 'export * as x from "./lib";',
      "d.ts": 'import * as c from "./c";\nuse(c);',
    },
    EVERY_VALUE,
  ],
  "a barrel": [
    {
      "c.ts": 'export { a as q, b } from "./lib";',
      "d.ts": 'import * as c from "./c";\nuse(c.q);',
    },
    only("a"),
  ],
  "a barrel that is handed on": [
    {
      "c.ts": 'export { a, type T } from "./lib";',
      "d.ts": 'import * as c from "./c";\nuse(c);',
    },
    only("a"),
  ],
  "a load": [`const m = ${LOAD};\nuse(m.a);`, only("a")],
  "a load that is destructured": [`const { a } = ${LOAD};`, only("a")],
  "a load that is destructured with a rest": [
    `const { a, ...rest } = ${LOAD};`,
    EVERY_VALUE,
  ],
  "a load in then": ['import("./lib").then((m) => m.a);', only("a")],
  "a load that is handed on": ['import("./lib").then(use);', EVERY_VALUE],
  "a promise of a load": [
    'const p = import("./lib");\nuse((await p).a);',
    EVERY_VALUE,
  ],
  "a load in an object": [
    `const o = { m: ${LOAD} };\nuse(o.m.a);`,
    EVERY_VALUE,
  ],
  "a load that is exported": [`export const m = ${LOAD};`, EVERY_VALUE],
  "a lazy component": ['const L = lazy(() => import("./lib"));', EVERY_VALUE],
  require: [{ "c.js": 'const m = require("./lib");\nuse(m.a);' }, only("a")],
  "require that is destructured": [
    { "c.js": 'const { a } = require("./lib");' },
    only("a"),
  ],
  "require that is handed on": [
    { "c.js": 'use(require("./lib"));' },
    EVERY_VALUE,
  ],
  "a mock with only the path": ['vi.mock(import("./lib"));', NOTHING],
  "a mock that replaces a name": [
    'vi.mock(import("./lib"), () => ({ b: 1 }));',
    NOTHING,
  ],
  "a mock with options": ['vi.mock("./lib", { spy: true });', NOTHING],
  "a mock with a function from elsewhere": [
    'vi.mock("./lib", mockLib);',
    NOTHING,
  ],
  "a mock that loads the original": [
    'vi.mock(import("./lib"), async (load) => ({ ...(await load()), b: 1 }));',
    NOTHING,
  ],
  "a mock by path that loads the original": [
    'vi.mock("./lib", async (load) => ({ ...(await load<typeof import("./lib")>()) }));',
    NOTHING,
  ],
  "a mock by path that loads the original with vi.importActual": [
    'vi.doMock("./lib", async () => { const m = await vi.importActual("./lib"); return { ...m, a: m.a }; });',
    NOTHING,
  ],
  "a mock that calls the original": [
    'vi.mock("./lib", async (load) => { const m = await load(); return { a: () => m.a() }; });',
    NOTHING,
  ],
  "a mock that names the module in the type of the original": [
    `${X}vi.mock("./lib", async (load) => ({ ...(await load<typeof x>()) }));`,
    NOTHING,
  ],
  "a mock that names a type of the module": [
    'vi.mock("./lib", () => ({ a: {} as import("./lib").T }));',
    only("T"),
  ],
  "a mock of another module": [
    'vi.mock("./other", async () => ({ ...(await vi.importActual("./lib")) }));',
    EVERY_VALUE,
  ],
  "a mock of another module with the same name for the original": [
    [
      'vi.mock("./lib", async () => { const m = await vi.importActual("./lib"); return { ...m }; });',
      'vi.mock("./other", async () => { const m = await vi.importActual("./lib"); return { ...m }; });',
    ].join("\n"),
    EVERY_VALUE,
  ],
  "vi.importActual after a mock": [
    'vi.mock("./lib", () => ({}));\nuse(await vi.importActual("./lib"));',
    EVERY_VALUE,
  ],
  "vi.importActual": [
    'const m = await vi.importActual("./lib");\nuse(m.a);',
    only("a"),
  ],
  "vi.importActual that is destructured": [
    'const { a } = await vi.importActual<Lib>("./lib");',
    only("a"),
  ],
  "vi.importActual that is handed on": [
    'use({ ...(await vi.importActual("./lib")) });',
    EVERY_VALUE,
  ],
  "vi.importActual with the type of an imported module": [
    `${X}const { a } = await vi.importActual<typeof x>("./lib");`,
    only("a"),
  ],
  "another call with the type of an imported module": [
    `${X}const { a } = await load<typeof x>("./lib");`,
    EVERY_VALUE,
  ],
  "vi.importMock": ['const { b } = await vi.importMock("./lib");', only("b")],
  "jest.requireActual": [
    'const m = jest.requireActual("./lib");\nuse(m.a);',
    only("a"),
  ],
  "jest.requireActual that is destructured": [
    'const { a } = jest.requireActual("./lib");',
    only("a"),
  ],
  "jest.requireActual in a mock": [
    'jest.mock("./lib", () => ({ ...jest.requireActual("./lib"), b: 1 }));',
    NOTHING,
  ],
  "jest.requireActual with the type of the module": [
    'const { a } = jest.requireActual<typeof import("./lib")>("./lib");',
    only("a"),
  ],
  "the type of an import": ['let v: import("./lib").T;', only("T")],
  "the type of an import in a .d.ts file": [
    { "c.d.ts": 'declare const v: import("./lib").T;' },
    only("T"),
  ],
  "a member of the type of an import": [
    'let v: import("./lib").T.Inner;',
    only("T"),
  ],
  "typeof import": ['let v: typeof import("./lib");', EVERY_VALUE],
  "typeof import with a name": ['let v: typeof import("./lib").a;', only("a")],
  "typeof import with a name in brackets": [
    { "c.d.ts": 'declare const a: typeof import("./lib")["a"];' },
    only("a"),
  ],
  "the type of an import with a name in brackets": [
    'type A = import("./lib")["T"];',
    only("T"),
  ],
  "the type of an import through a barrel": [
    {
      "c.ts": 'export type { T as U } from "./lib";',
      "d.ts": 'let v: import("./c").U;',
    },
    only("T"),
  ],
  "the type of an import through export * as": [
    {
      "c.ts": 'export * as x from "./lib";',
      "d.ts": 'let v: import("./c").x.T;',
    },
    only("T"),
  ],
  "a load with a variable in the path": [
    "const name = f();\n(await import(`./${name}.ts`)).a();",
    EVERY_VALUE,
  ],
  "a load with a variable in the path of a folder": [
    { "main/c.ts": "use(await import(`../l${name}`));" },
    EVERY_VALUE,
  ],
  "a load with a variable that leads elsewhere": [
    "use(await import(`./langs/${name}.ts`));",
    NOTHING,
  ],
  "a load of a joined path": ['use(await import("./l" + name));', EVERY_VALUE],
  "a load of a joined path without a variable": [
    'use(await import("./" + "lib"));',
    EVERY_VALUE,
  ],
  "a load of a joined path that leads elsewhere": [
    'use(await import("./langs/" + name + ".ts"));',
    NOTHING,
  ],
  "a load of a joined path that starts with a constant": [
    {
      "main/c.ts":
        'const dir = "..";\nuse(await import(dir + "/" + (n + 1) + ".ts"));',
    },
    EVERY_VALUE,
  ],
  "a load of a path in backticks that starts with a constant": [
    'const dir = "./";\nuse(await import(`${dir}l${name}.ts`));',
    EVERY_VALUE,
  ],
  "a load of a path in a constant": [
    'const p = "./lib";\nuse(await import(p));',
    EVERY_VALUE,
  ],
  "a load of a path in backticks": ["use(await import(`./lib`));", EVERY_VALUE],
  "a load of a folder in a constant": [
    {
      "main/index.ts": 'export { a } from "../lib";',
      "c.ts": 'const p = "./main";\nuse(await import(p));',
    },
    only("a"),
  ],
  "a method with the same name as vi.importActual": [
    'other.importActual("./lib");',
    NOTHING,
  ],
  "a component file": [
    {
      "c.vue": `<script setup lang="ts">\n${X}</script>\n<template><x.a /></template>`,
    },
    [],
  ],
};

describe("what counts as a use of a module object", () => {
  const folderOf = (name: string) => name.replaceAll(/\W+/g, "-");
  const query = createProject(
    Object.fromEntries(
      Object.entries(CASES).flatMap(([name, [code]]) =>
        Object.entries({
          "lib.ts": LIB,
          ...(typeof code === "string" ? { "c.tsx": code } : code),
        }).map(([file, text]) => [`${folderOf(name)}/${file}`, `${text}\n`]),
      ),
    ),
  );
  const { rows } = query(
    "--recipe",
    "unimported-exports",
    "--params",
    "row_limit=-1,include_uncertain=1",
  );

  it.each(
    Object.entries(CASES).map(([name, [, unused]]) => [name, unused] as const),
  )("%s", (name, unused) => {
    const found = rows
      .filter(({ file_path }) => file_path === `${folderOf(name)}/lib.ts`)
      .filter(({ used }) => used !== "unknown")
      .map((row) => String(row["name"]));
    expect(found.toSorted()).toEqual(unused.toSorted());
  });
});

describe("the message about modules that are handed on", () => {
  const query = createProject({
    "package.json": '{ "name": "app", "private": true }',
    "ui/passed.ts": `export const one = 1;
export const two = 2;
export const used = 3;
export type Three = 3;
export function idle() {}
export function busy() {}
busy();`,
    "ui/main.ts":
      'import * as passed from "./passed";\nimport { used } from "./passed";\nuse(used, passed.two);\nuse(passed);',
    "lib/mocked.ts": "export const real = 1;",
    "lib/mocked.test.ts": 'import * as all from "./mocked";\nuse(all);',
  });
  const noticeOf = (recipe: string, ...params: string[]) =>
    query(
      "--recipe",
      recipe,
      ...(params.length > 0 ? ["--params", params.join()] : []),
    ).notice;
  const say = (subject: string, places: string) =>
    `${subject} left out that may be unused. The code hands on the whole module as an object, so Codemap can't tell what is used of it: ${places}.`;
  const inUi = "ui/passed.ts (3: one, idle, busy) in ui/main.ts:4";
  const inLib = "lib/mocked.ts (1: real) in lib/mocked.test.ts:2";

  it("counts the exports that nothing takes by name", () => {
    expect(noticeOf("unimported-exports")).toBe(
      say("4 exports are", `${inUi}, ${inLib}`),
    );
  });

  it("asks for the same rows as the list", () => {
    expect(noticeOf("unimported-exports", "path_prefix=lib/")).toBe(
      say("1 export is", inLib),
    );
    expect(noticeOf("unimported-exports", "count_test_imports=false")).toBe(
      say("3 exports are", inUi),
    );
    expect(
      noticeOf(
        "unimported-exports",
        "path_prefix=lib/",
        "count_test_imports=false",
      ),
    ).toBeUndefined();
  });

  it("names the exports of one file, however many they are", () => {
    const names = Array.from({ length: 12 }, (_, n) => `name${n}`);
    const many = createProject({
      "ui/big.ts": names.map((name) => `export const ${name} = 1;`).join("\n"),
      "ui/big.tsx": "export const other = 1;",
      "main.ts": 'import * as big from "./ui/big";\nuse(big);',
    });
    const all = "ui/big.ts (12) in main.ts:2";
    const each = `ui/big.ts (12: ${names.join(", ")}) in main.ts:2`;
    const ask = (param: string) =>
      many("--recipe", "unimported-exports", "--params", param);
    expect(ask("path_prefix=ui/").notice).toBe(say("12 exports are", all));
    expect(ask("path_prefix=ui/big.ts").notice).toBe(
      say("12 exports are", each),
    );
    const ofFile = ask("file_path=ui/big.ts");
    expect(ofFile.notice).toBe(say("12 exports are", each));
    expect(ofFile.rows).toEqual([]);
    expect(ask("file_path=ui/big.tsx,include_uncertain=1").rows).toHaveLength(
      1,
    );
  });

  it.each(["unimported-exports", "exported-functions-without-callers"])(
    "%s takes ./ before a path and says when a file isn't in the index",
    (recipe) => {
      const one = createProject({
        "ui/a.ts": "export function a() {}",
        "ui/b.ts": "export function b() {}",
      });
      const ask = (param: string) =>
        one(
          "--recipe",
          recipe,
          "--params",
          `${param},include_uncertain=1`,
        ).rows.map(({ name }) => name);
      expect(ask("file_path=./ui/a.ts")).toEqual(["a"]);
      expect(ask("path_prefix=./ui/b")).toEqual(["b"]);
      expect(ask("path_prefix=./")).toEqual(["a", "b"]);
      const said = (param: string) =>
        one("--recipe", recipe, "--params", param).messages;
      const UNKNOWN =
        "ui/zz.ts isn't in the index, so this empty list says nothing about it. Check the path. For a folder use `path_prefix`.";
      expect(said("file_path=ui/a.ts")).not.toContain("isn't in the index");
      expect(said("file_path=ui/zz.ts")).toContain(UNKNOWN);
    },
  );

  it("counts each export once, at its first place", () => {
    const many = createProject({
      ...Object.fromEntries(
        ["a", "b", "c", "d", "e"].map((name) => [
          `${name}.ts`,
          `export const ${name}1 = 1;\nexport const ${name}2 = 2;\nexport const ${name}3 = 3;`,
        ]),
      ),
      "barrel.ts": 'export * from "./a";\nexport * from "./b";',
      "main.ts": ["barrel", "a", "b", "c", "d", "e"]
        .map((name) => `import * as ${name} from "./${name}";\nuse(${name});`)
        .join("\n"),
    });
    expect(many("--recipe", "unimported-exports").notice).toBe(
      say(
        "15 exports are",
        "barrel.ts (6) in main.ts:2, c.ts (3) in main.ts:8, d.ts (3) in main.ts:10 and 3 in 1 more module",
      ),
    );
  });

  it("counts only functions without a call for the list of functions", () => {
    expect(noticeOf("exported-functions-without-callers")).toBe(
      say("1 function is", "ui/passed.ts (1: idle) in ui/main.ts:4"),
    );
    const one = createProject({
      "ui/a.ts": "export function a() {}",
      "ui/a.tsx": "export function b() {}",
    });
    const recipe = ["--recipe", "exported-functions-without-callers"];
    const params = "file_path=ui/a.ts,include_uncertain=1";
    expect(one(...recipe, "--params", params).rows).toEqual([
      expect.objectContaining({ name: "a" }),
    ]);
  });

  it("says nothing with other recipes", () => {
    expect(noticeOf("fan-in")).toBeUndefined();
  });

  it("has the places in a table for your own SQL", () => {
    expect(
      query("SELECT * FROM module_object_uses ORDER BY module, name").rows,
    ).toEqual([
      {
        module: "lib/mocked.ts",
        name: "*",
        file_path: "lib/mocked.test.ts",
        line_start: 2,
      },
      {
        module: "ui/passed.ts",
        name: "*",
        file_path: "ui/main.ts",
        line_start: 4,
      },
      {
        module: "ui/passed.ts",
        name: "two",
        file_path: "ui/main.ts",
        line_start: 3,
      },
    ]);
  });
});

describe("exported-functions-without-callers", () => {
  it("leaves out what the code takes from a module object", () => {
    const query = createProject({
      "api.ts":
        "export function taken() {}\nexport function idle() {}\nexport default function main() {}",
      "barrel.ts":
        'export { taken as renamed, idle, default as main } from "./api";',
      "main.ts":
        'import * as all from "./barrel";\nconst { renamed, main } = all;',
      "in-template.ts": "export function shown() {}\nexport function lost() {}",
      "View.vue":
        '<script setup>\nimport { shown } from "./in-template";\n</script>\n<template>{{ shown() }}</template>',
    });
    expect(
      query("--recipe", "exported-functions-without-callers").rows.map(
        ({ name }) => name,
      ),
    ).toEqual(["idle", "lost"]);
  });
});

describe("unused-imports", () => {
  it("doesn't take a property with the same name for a use", () => {
    const query = createProject({
      "colors.ts":
        "export const RED = 1;\nexport const BLUE = 2;\nexport enum Kind { RED, BLUE }",
      "main.ts":
        'import { BLUE, Kind, RED } from "./colors";\nuse(Kind.RED, Kind.BLUE, { BLUE });',
    });
    expect(
      query("--recipe", "unused-imports").rows.map(
        (row) => row["unused_names"],
      ),
    ).toEqual(['["RED"]']);
  });
});

describe("a gate on unimported-exports", () => {
  it("compares with the module objects of the base commit", () => {
    const root = realpathSync(makeDir("codemap-module-objects-gate-"));
    initGitRepository(root);
    commitProjectFiles(root, "base", {
      ".codemap/config.json": JSON.stringify({
        gates: [
          {
            name: "Unused",
            recipe: "unimported-exports",
            scope: "introduced",
            level: "error",
          },
        ],
      }),
      "lib.ts": "export const a = 1;\nexport const old = 2;\n",
      "passed.ts": "export const kept = 1;\n",
      "main.ts":
        'import * as lib from "./lib";\nimport * as passed from "./passed";\nuse(lib.a, passed);\n',
    });
    gitRun(root, "switch", "-q", "-c", "change");
    commitProjectFiles(root, "head", {
      "main.ts":
        'import * as lib from "./lib";\nimport * as passed from "./passed";\nuse(lib, passed);\nuse(lib.a);\n',
    });
    const gate = () =>
      JSON.parse(
        spawnSync(
          process.execPath,
          [CLI, "--root", root, "gate", "--base", "main", "--json"],
          { encoding: "utf8" },
        ).stdout,
      ).gates[0];
    expect(gate()).toMatchObject({ status: "pass" });
    expect(gate().warnings.join()).toMatch(
      /2 (exports are left out|whose whole module)/,
    );
    commitProjectFiles(root, "unused", {
      "main.ts":
        'import * as passed from "./passed";\nuse(passed.other);\nimport "./lib";\n',
    });
    const { status, rows } = gate();
    expect(status).toBe("fail");
    expect(rows.map((row: Row) => row["name"])).toEqual(["a", "kept"]);
  });
});

describe("a module object through two barrels", () => {
  const TO_OBJECT: Record<string, (from: string) => string> = {
    "export * as": (from) => `export * as ns from "./${from}";`,
    "export { ns }": (from) =>
      `import * as ns from "./${from}";\nexport { ns };`,
    "export { a as ns }": (from) =>
      `import * as a from "./${from}";\nexport { a as ns };`,
  };
  const TO_NAMES: Record<string, (from: string) => string> = {
    "export *": (from) => `export * from "./${from}";`,
    "export { ns } from": (from) => `export { ns } from "./${from}";`,
  };
  const MIXES = Object.entries(TO_OBJECT).flatMap(([first, inner]) => [
    ...Object.entries(TO_OBJECT).map(
      ([second, outer]) =>
        [`${second} behind ${first}`, inner, outer, "ns.ns"] as const,
    ),
    ...Object.entries(TO_NAMES).map(
      ([second, outer]) =>
        [`${second} behind ${first}`, inner, outer, "ns"] as const,
    ),
  ]);
  const root = realpathSync(makeDir("codemap-two-barrels-"));
  initGitRepository(root);
  commitProjectFiles(
    root,
    "base",
    Object.fromEntries(
      MIXES.flatMap(([, inner, outer, object], i) =>
        Object.entries({
          "lib.ts": `export function target${i}() {}\nexport function spare() {}`,
          "b1.ts": inner("lib"),
          "b2.ts": outer("b1"),
          "c.ts": `import { ns } from "./b2";\n${object}.target${i}();`,
          "d.ts": `import * as all from "./b2";\nuse(all.${object}.target${i});`,
        }).map(([file, text]) => [`${i}/${file}`, `${text}\n`]),
      ),
    ),
  );
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [CLI, "--root", root, ...args], {
      encoding: "utf8",
    }).stdout;
  const cases = MIXES.map(([name], i) => [name, i] as const);
  const rowsOf = (recipe: string) =>
    JSON.parse(
      run("query", "--json", "--recipe", recipe, "--params", "row_limit=-1"),
    ) as Row[];
  const unused = [
    "unimported-exports",
    "exported-functions-without-callers",
  ].map(rowsOf);

  it.each(cases)("%s: the recipes list only the rest", (_name, i) => {
    for (const rows of unused) {
      const inLib = rows.filter((row) => row["file_path"] === `${i}/lib.ts`);
      expect(inLib.map((row) => row["name"])).toEqual(["spare"]);
    }
  });

  it.each(cases)("%s: impact names the uses", (_name, i) => {
    const answer = JSON.parse(run("impact", `target${i}`, "--json"));
    const placesIn = (rows: Row[]) =>
      rows.map((row) => `${row["file_path"]}:${row["line_start"]}`);
    expect(placesIn(answer.possible_calls.places)).toEqual([`${i}/c.ts:2`]);
    expect(placesIn(answer.matches)).toEqual([`${i}/d.ts:2`]);
  });

  it("codemap changes knows the uses, and when the last one is gone", () => {
    const changed = (files: (i: number) => Record<string, string>) => {
      writeProjectFiles(
        root,
        Object.assign({}, ...MIXES.map((_mix, i) => files(i))),
      );
      return JSON.parse(run("changes", "--json", "--limit", "100"));
    };
    const edited = changed((i) => ({
      [`${i}/lib.ts`]: `export function target${i}() {\n  return 1;\n}\nexport function spare() {}\n`,
    }));
    const uses = (edited.list as Row[]).map((row) => [
      row["name"],
      (row["used_in"] as { places: unknown }).places,
    ]);
    expect(Object.fromEntries(uses)).toEqual(
      Object.fromEntries(
        MIXES.map((_mix, i) => [
          `target${i}`,
          [
            { file_path: `${i}/c.ts`, line_start: 2 },
            { file_path: `${i}/d.ts`, line_start: 2 },
          ],
        ]),
      ),
    );
    const removed = changed((i) => ({
      [`${i}/lib.ts`]: `export function target${i}() {}\nexport function spare() {}\n`,
      [`${i}/c.ts`]: "",
      [`${i}/d.ts`]: "",
    }));
    const lost = (removed.lost_last_use as Row[]).map((row) => row["name"]);
    expect(lost).toEqual(
      expect.arrayContaining(MIXES.map((_mix, i) => `target${i}`)),
    );
    expect(lost).not.toContain("spare");
  });
});

describe("names that only a type, a test or a path with a variable takes", () => {
  const root = realpathSync(makeDir("codemap-other-uses-"));
  const LIB_FILE = `${LIB}export const c = 3;\n`;
  initGitRepository(root);
  commitProjectFiles(root, "base", {
    "lib.ts": LIB_FILE,
    "types.d.ts": 'declare const v: import("./lib").T;\n',
    "lib.test.ts":
      'const { a } = await vi.importActual<typeof import("./lib")>("./lib");\nuse(a);\n',
    "made.ts": "export const made = create();\n",
    "uses-made.ts": 'import * as x from "./made";\nuse(x.made);\n',
    "langs/en.ts": "export function hello() {}\n",
    "main.ts": "(await import(`./langs/${lang}.ts`)).hello();\n",
  });
  const run = (...args: string[]) =>
    JSON.parse(
      spawnSync(process.execPath, [CLI, "--root", root, ...args], {
        encoding: "utf8",
      }).stdout,
    );
  const unused = (...params: string[]) =>
    run(
      "query",
      "--json",
      "--recipe",
      "unimported-exports",
      "--params",
      ["row_limit=-1", ...params].join(),
    ).map((row: Row) => row["name"]);

  it("the list can leave out what only a test takes", () => {
    expect(unused().toSorted()).toEqual(["b", "c"]);
    expect(unused("count_test_imports=0").toSorted()).toEqual(["a", "b", "c"]);
  });

  it("knows them again when the file was away", () => {
    rmSync(join(root, "lib.ts"));
    expect(unused()).toEqual([]);
    writeProjectFiles(root, { "lib.ts": LIB_FILE });
    expect(unused().toSorted()).toEqual(["b", "c"]);
  });

  it("find-dynamic-imports has the loads and not the types", () => {
    const rows = run("query", "--json", "--recipe", "find-dynamic-imports");
    expect(rows.map((row: Row) => row["file_path"])).toEqual([
      "lib.test.ts",
      "main.ts",
    ]);
  });

  it("impact names the uses", () => {
    expect(run("impact", "T", "--json").answer).toContain(
      "1 line in 1 file uses it, first types.d.ts:1",
    );
    expect(run("impact", "made", "--json").answer).toBe(
      "`made` is a constant, and codemap knows of no call of it. It is used without a call in 1 line of 1 file.",
    );
    expect(
      run("impact", "hello", "--json").not_checked.module_passed_on,
    ).toEqual([{ name: "hello", uses: 1, places: ["main.ts:1"] }]);
  });

  it("codemap changes names the uses", () => {
    writeProjectFiles(root, {
      "lib.ts": LIB_FILE.replace("q: 1", "q: 2").replace("a: any = 1", "a = 2"),
      "langs/en.ts": "export function hello() { return 1; }\n",
    });
    const { list } = run("changes", "--json");
    const placesOf = (name: string) => {
      const { used_in, possible_uses } = list.find(
        (row: Row) => row["name"] === name,
      );
      return [used_in.places, used_in.test_files, possible_uses.first];
    };
    expect(placesOf("T")).toEqual([
      [{ file_path: "types.d.ts", line_start: 1 }],
      [],
      [],
    ]);
    expect(placesOf("a")).toEqual([[], ["lib.test.ts"], []]);
    expect(placesOf("hello")).toEqual([
      [],
      [],
      [{ file_path: "main.ts", line_start: 1 }],
    ]);
  });

  it("codemap changes says that a type lost its last use", () => {
    gitRun(root, "checkout", "-q", "--", ".");
    writeProjectFiles(root, { "types.d.ts": "declare const v: 1;\n" });
    const lost = run("changes", "--json").lost_last_use as Row[];
    expect(lost.map((row) => row["name"])).toEqual(["T"]);
  });
});

describe("impact of what a mock of the same module does", () => {
  const inMock = (
    load: string,
    returned: string,
    [mock, factory] = ["vi.mock", "async (load) =>"],
  ) =>
    `${mock}("./lib", ${factory} { const real = ${load};\nreturn { ${returned} };\n});`;
  const jest: [string, string] = ["jest.mock", "() =>"];
  const CALLS = [
    inMock(
      'await vi.importActual("./lib")',
      "...real, NAME: () => real.NAME()",
    ),
    inMock(
      'await vi.importActual<typeof import("./lib")>("./lib")',
      "NAME: () => real.NAME()",
    ),
    inMock('jest.requireActual("./lib")', "NAME: () => real.NAME()", jest),
    inMock("await load()", "...real, NAME: () => real.NAME()"),
    inMock(
      'await load<typeof import("./lib")>()',
      "...real, NAME: () => real.NAME()",
    ),
  ];
  const MAY = [
    "\nvi.mock('./lib', mockLib);",
    "vi.mock('./lib',\n(load) => mockLib(load));",
    inMock("await load()", "NAME: wrap(real)"),
    inMock("await vi.importActual('./lib')", "...real, NAME: real[key]"),
  ];
  const NONE = [
    inMock('await vi.importActual("./lib")', "...real, other: 1"),
    inMock("await load()", "...real, other: 1"),
    inMock('jest.requireActual("./lib")', "...real, other: 1", jest),
    'vi.mock("./lib", async (load) => ({ ...(await load()), other: 1 }));',
    'vi.mock("./lib", async () => ({ ...(await vi.importActual("./lib")) }));',
    'jest.mock("./lib", () => ({ ...jest.requireActual("./lib") }));',
    'jest.mock("./lib", mockLib);',
    'vi.mock("./lib", () => ({ other: 1 }));',
    'vi.mock("./lib", { spy: true });',
  ];
  const OTHER_MOCK = [
    'vi.mock("./lib", async () => { const real = await vi.importActual("./lib"); return { ...real }; });',
    'vi.mock("./b", async () => { const real = await vi.importActual("./lib");',
    "return { ...real }; });",
  ].join("\n");
  const ALL = [...CALLS, ...MAY, OTHER_MOCK, ...NONE];

  const root = realpathSync(makeDir("codemap-mocks-"));
  writeProjectFiles(
    root,
    Object.fromEntries(
      ALL.flatMap((code, i) => [
        [`${i}/lib.ts`, `export function save${i}() {}\n`],
        [`${i}/lib.test.ts`, `${code.replaceAll("NAME", `save${i}`)}\n`],
      ]),
    ),
  );
  const impactOf = (code: string) => {
    const i = ALL.indexOf(code);
    const { stdout } = spawnSync(
      process.execPath,
      [
        CLI,
        "--root",
        root,
        "impact",
        `save${i}`,
        "--in",
        `${i}/lib.ts`,
        "--direction",
        "up",
        "--json",
      ],
      { encoding: "utf8" },
    );
    const { matches, not_checked } = JSON.parse(stdout);
    return {
      callers: matches.map((row: Row) => `${row["file_path"]}`),
      may: not_checked?.module_passed_on,
      i,
    };
  };

  it.each(CALLS)("names the call: %s", (code) => {
    const { callers, may, i } = impactOf(code);
    expect(callers).toContain(`${i}/lib.test.ts`);
    expect(may).toBeUndefined();
  });

  it.each([...MAY, OTHER_MOCK])("names the place as may: %s", (code) => {
    const { may, i } = impactOf(code);
    expect(may).toEqual([
      {
        name: `save${i}`,
        uses: 1,
        only_tests: true,
        places: [`${i}/lib.test.ts:${code === OTHER_MOCK ? 3 : 2}`],
      },
    ]);
  });

  it.each(NONE)("has no doubt: %s", (code) => {
    const { callers, may } = impactOf(code);
    expect(callers).toEqual([]);
    expect(may).toBeUndefined();
  });
});
