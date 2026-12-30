import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { createRenameProject } from "../test-helpers/rename-project";

let project: ReturnType<typeof createRenameProject>;

beforeEach(() => {
  project = createRenameProject();
});

afterEach(() => {
  project.remove();
});

async function expectRefused(
  files: Record<string, string>,
  args: string[],
  message: string,
) {
  await project.index(files);
  const run = await project.run(["rename", ...args, "--yes", "--json"]);
  expect(JSON.parse(run.out).error).toContain(message);
  expect(run.exitCode).toBe(1);
  expect(project.read(Object.keys(files))).toEqual(files);
}

async function renameAndList(
  files: Record<string, string>,
  args: string[],
): Promise<string[]> {
  await project.index(files);
  const run = await project.run(["rename", ...args, "--yes", "--json"]);
  expect(run.exitCode, run.out + run.err).toBe(0);
  const payload = JSON.parse(run.out);
  expect(payload.applied).toBe(true);
  return (payload.skipped_uses ?? []).map(
    (use: { file_path: string; line_start: number }) =>
      `${use.file_path}:${use.line_start}`,
  );
}

const fnLib = "export function fn() { return 1 }\n";

describe("rename-preview as a query", () => {
  const preview = (params: string) =>
    project.run([
      "query",
      "--json",
      "-r",
      "rename-preview",
      "--params",
      params,
    ]);

  it("says why it has no rows, in the words of codemap rename", async () => {
    await project.index({
      "store.ts": "export class Store {\n  save() {}\n}\n",
      "a.ts": fnLib,
    });
    const member = await preview("old=save,new=store");
    expect(JSON.parse(member.out)).toEqual([]);
    expect(member.err).toContain(
      "codemap rename: store.ts:2 is a method of Store. codemap can't find every use of a class member, so it does not rename it.",
    );
    const unknown = await preview("old=nobody,new=store");
    expect(unknown.err).toContain('codemap rename: no symbol named "nobody".');
    const possible = await preview("old=fn,new=go");
    expect(JSON.parse(possible.out)).toHaveLength(1);
    expect(possible.err).not.toContain("codemap rename");
  });
});

describe("codemap rename refuses", () => {
  for (const [name, message] of [
    ["a-b", '"a-b" is not a valid name'],
    ["1x", '"1x" is not a valid name'],
    ["class", '"class" is a reserved word'],
    ["await", '"await" is a reserved word'],
    ["fn", "is already the name"],
  ] as const) {
    it(`the new name ${name}`, async () => {
      await expectRefused({ "a.ts": fnLib }, ["fn", name], message);
    });
  }

  it("a new name that a local variable would capture", async () => {
    await expectRefused(
      {
        "a.ts":
          "export const total = 1;\nexport function f(sum: number) { return total + sum; }\n",
      },
      ["total", "sum"],
      "a.ts:2",
    );
  });

  it("a new name that captures another use", async () => {
    await expectRefused(
      {
        "a.ts":
          "export const sum = 1;\nexport function f(total: number) {\n  return total + sum;\n}\n",
      },
      ["total", "sum"],
      "a.ts:3",
    );
  });

  it("a new name that an inline function parameter would capture", async () => {
    await expectRefused(
      {
        "a.ts":
          "export const total = 1;\nexport const f = [1].map(function (sum) {\n  return total + sum;\n});\n",
      },
      ["total", "sum"],
      "a.ts:2",
    );
  });

  it("a new name that exists next to the definition", async () => {
    await expectRefused(
      {
        "a.ts": `${fnLib}export function other() { return 2 }\n`,
        "use.ts": 'import { fn, other } from "./a";\nfn(); other();\n',
      },
      ["fn", "other"],
      "a.ts:2",
    );
  });

  it("a new name that a file with an edit already uses", async () => {
    await expectRefused(
      {
        "a.ts": fnLib,
        "use.ts": 'import { fn } from "./a";\nconst go = 1;\nfn(go);\n',
      },
      ["fn", "go"],
      "use.ts:2",
    );
  });

  it("a new name that a barrel already exports", async () => {
    await expectRefused(
      {
        "a.ts": fnLib,
        "b.ts": "export const go = 1;\n",
        "index.ts": 'export * from "./a";\nexport * from "./b";\n',
      },
      ["fn", "go"],
      "b.ts:1",
    );
  });

  it("the parameter this", async () => {
    await expectRefused(
      { "a.ts": "export function f(this: { a: 1 }) { return this.a }\n" },
      ["this", "self"],
      '"this" is not a name',
    );
  });

  it("a type parameter of an interface that another module extends", async () => {
    await expectRefused(
      {
        "a.ts": "export interface R<S> { a: S }\n",
        "b.ts":
          'import type {} from "./a";\ndeclare module "./a" { interface R<S> { c: S } }\n',
      },
      ["S", "Z", "--define-in", "a.ts"],
      "a.ts:1",
    );
  });

  it("a path outside the project", async () => {
    const files = { "src/a.ts": fnLib };
    for (const flag of ["--define-in", "--in-file"]) {
      for (const path of ["../elsewhere/src/a.ts", "/elsewhere/src/a.ts"]) {
        await expectRefused(
          files,
          ["fn", "go", flag, path],
          `"${path}" is outside the project`,
        );
      }
    }
  });

  it("a declaration inside a module that is not the renamed one", async () => {
    await expectRefused(
      {
        "a.ts":
          'export function Reg() {}\ndeclare module "pkg" { interface Reg { a: 1 } }\n',
      },
      ["Reg", "New"],
      "a.ts:2",
    );
  });

  it("a name that another script already declares", async () => {
    await expectRefused(
      {
        "a.ts": "function fn() {}\n",
        "b.ts": "function go() {}\nfn();\n",
      },
      ["fn", "go"],
      "b.ts:1",
    );
  });

  it("a lowercase name for a component", async () => {
    await expectRefused(
      {
        "a.tsx":
          "export function Panel() { return null }\nexport const a = <Panel />;\n",
      },
      ["Panel", "panel"],
      "a.tsx:2",
    );
  });

  for (const [title, source, name] of [
    [
      "the JSX namespace",
      "export namespace JSX { export type Element = 1 }\n",
      "JSX",
    ],
    [
      "a type parameter of a merged interface",
      "export interface R<S> { a: S }\nexport interface R<S> { b: S }\n",
      "S",
    ],
    ["a method", "class A { run() {} }\nnew A().run();\n", "run"],
    ["a getter", "class A { get size() { return 1 } }\n", "size"],
    ["a property", "class A { size = 1 }\n", "size"],
    [
      "a constructor property",
      "class A { constructor(private size: number) { this.size; } }\n",
      "size",
    ],
    [
      "a member of a namespace",
      "namespace N { export const size = 1 }\nN.size;\n",
      "size",
    ],
    ["a module name", 'declare module "pkg" { const a: 1 }\n', "pkg"],
    [
      "a declaration inside another module",
      'export {};\ndeclare module "pkg" { interface Reg { a: 1 } }\n',
      "Reg",
    ],
    [
      "a global declaration",
      "export {};\ndeclare global { interface Window { a: 1 } }\n",
      "Window",
    ],
  ] as const) {
    it(title, async () => {
      await expectRefused({ "a.ts": source }, [name, "other"], "a.ts:");
    });
  }

  it("an unknown name, file or kind", async () => {
    const files = { "a.ts": fnLib };
    await expectRefused(files, ["nope", "x"], 'no symbol named "nope"');
    await expectRefused(
      files,
      ["fn", "x", "--define-in", "nope.ts"],
      '"nope.ts" is not an indexed file',
    );
    await expectRefused(
      files,
      ["fn", "x", "--kind", "class"],
      'no class named "fn"',
    );
  });

  it("a symbol whose file has a syntax error", async () => {
    const files = {
      "lib.ts": "export function foo() {}\nconst broken = (\n",
      "u.ts": 'import { foo } from "./lib"; foo();\n',
    };
    await expectRefused(files, ["foo", "bar"], "lib.ts:");
    await expectRefused(
      files,
      ["foo", "bar", "--define-in", "lib.ts"],
      "syntax error",
    );
  });
});

describe("codemap rename accepts", () => {
  it("a path that starts with ./", async () => {
    expect(
      await renameAndList({ "a.ts": fnLib }, [
        "fn",
        "go",
        "--define-in",
        "./a.ts",
      ]),
    ).toEqual([]);
    expect(project.read(["a.ts"])["a.ts"]).toContain("function go()");
  });

  it("a new name that only unrelated scopes use", async () => {
    expect(
      await renameAndList(
        {
          "a.ts":
            "export function f(i: number) { return i }\nexport function g(idx: number) { return { idx, i: idx }.i }\nexport const h = { idx: 1 }.idx;\n",
        },
        ["i", "idx"],
      ),
    ).toEqual([]);
  });
});

describe("codemap rename accepts a name that means something else", () => {
  async function expectAccepted(
    before: Record<string, string>,
    args: string[],
    after: Record<string, string>,
  ) {
    expect(await renameAndList(before, args)).toEqual([]);
    expect(project.read(Object.keys(after))).toEqual(after);
  }

  it("a value named like a type", async () => {
    await expectAccepted(
      {
        "a.ts":
          "export const total = 1;\nexport type sum = number;\nexport const u: sum = total;\n",
        "index.ts": 'export * from "./a";\n',
      },
      ["total", "sum"],
      {
        "a.ts":
          "export const sum = 1;\nexport type sum = number;\nexport const u: sum = sum;\n",
      },
    );
  });

  it("but not when one list would export both", async () => {
    await expectRefused(
      {
        "a.ts":
          "const total = 1;\ntype sum = number;\nexport { total, sum };\n",
      },
      ["total", "sum"],
      "a.ts:3",
    );
  });

  it("but not when a plain import would take a local value's name", async () => {
    await expectRefused(
      {
        "a.ts": "export type Total = number;\n",
        "use.ts":
          'import { Total } from "./a";\nconst sum = 1;\nexport const y: Total = sum;\n',
      },
      ["Total", "sum"],
      "use.ts:2",
    );
  });

  it("a name that an unrelated local with the old name sits next to", async () => {
    await expectAccepted(
      {
        "a.ts": fnLib,
        "b.ts":
          'import { fn } from "./a";\nfn();\nexport function other(fn: number) { const go = 1; return go + fn; }\n',
      },
      ["fn", "go", "--define-in", "a.ts"],
      {
        "b.ts":
          'import { go } from "./a";\ngo();\nexport function other(fn: number) { const go = 1; return go + fn; }\n',
      },
    );
  });

  it("but not when that local is renamed too", async () => {
    await expectRefused(
      {
        "a.ts": fnLib,
        "b.ts":
          'import { fn } from "./a";\nfn();\nexport function other(fn: number) { const go = 1; return go + fn; }\n',
      },
      ["fn", "go"],
      "b.ts:3",
    );
  });

  it("but not when --kind takes a type along that would clash", async () => {
    await expectRefused(
      {
        "a.ts":
          "export function fn() { return 1 }\nexport type fn = number;\nexport type go = string;\n",
      },
      ["fn", "go", "--kind", "function"],
      "a.ts:3",
    );
  });

  it("a nested name that the file also imports", async () => {
    await expectAccepted(
      {
        "a.ts": fnLib,
        "b.ts":
          'import { fn } from "./a";\nconst taken = fn();\nexport function f() { const fn = 2; return fn; }\nexport const z = taken;\n',
      },
      ["fn", "taken", "--define-in", "b.ts"],
      {
        "b.ts":
          'import { fn } from "./a";\nconst taken = fn();\nexport function f() { const taken = 2; return taken; }\nexport const z = taken;\n',
      },
    );
  });

  it("an absolute path inside the project", async () => {
    await project.index({ "a.ts": fnLib });
    const run = await project.run([
      "rename",
      "fn",
      "go",
      "--define-in",
      `${project.root}/a.ts`,
      "--yes",
    ]);
    expect(run.exitCode, run.err).toBe(0);
    expect(project.read(["a.ts"])["a.ts"]).toContain("function go()");
  });
});

describe("codemap rename lists what it leaves alone", () => {
  const scoped = ["fn", "go", "--define-in", "a.ts"];

  it("dynamic imports, require and mocks", async () => {
    expect(
      await renameAndList(
        {
          "a.ts": fnLib,
          "other.ts": fnLib,
          "use.ts": [
            'export async function a() { const { fn } = await import("./a"); return fn(); }',
            'export const b = async () => (await import("./a")).fn();',
            "export async function c() {",
            '  const m = await import("./a");',
            "  return m.fn();",
            "}",
            'import("./a").then((m) => m.fn());',
            'import("./a").then(({ fn: f }) => f());',
            'const { fn: r } = require("./a");',
            'export let t: typeof import("./a").fn;',
            'vi.mock("./a", () => ({ fn: () => 1 }));',
            'const o = await import("./other"); o.fn();',
            "export const own = { fn: 1 }.fn;",
            "",
          ].join("\n"),
        },
        scoped,
      ),
    ).toEqual([1, 2, 5, 7, 8, 9, 11].map((line) => `use.ts:${line}`));
  });

  it("a string that names a member of a module object", async () => {
    expect(
      await renameAndList(
        {
          "a.ts": fnLib,
          "use.ts": [
            'import * as L from "./a";',
            'vi.spyOn(L, "fn");',
            'console.log("fn");',
            'vi.spyOn({ fn: 1 }, "fn");',
            "",
          ].join("\n"),
        },
        scoped,
      ),
    ).toEqual(["use.ts:2"]);
  });

  it("later uses of a name taken from a dynamic import", async () => {
    expect(
      await renameAndList(
        {
          "a.ts": fnLib,
          "use.ts": [
            "export async function x() {",
            '  const { fn } = await import("./a");',
            "  fn();",
            "  return { fn };",
            "}",
            "export function y() {",
            "  const fn = 1;",
            "  return fn;",
            "}",
            "",
          ].join("\n"),
        },
        scoped,
      ),
    ).toEqual(["use.ts:2", "use.ts:3", "use.ts:4"]);
  });

  it("the key of a dynamic import when the local name is renamed too", async () => {
    expect(
      await renameAndList(
        {
          "a.ts": fnLib,
          "use.ts":
            'export async function x() {\n  const { fn } = await import("./a");\n  return fn();\n}\n',
        },
        ["fn", "go"],
      ),
    ).toEqual(process.env["CODEMAP_IN_RUST"] ? [] : ["use.ts:2"]);
  });

  it("uses of a module object whose name another scope reuses", async () => {
    expect(
      await renameAndList(
        {
          "a.ts": fnLib,
          "other.ts": fnLib,
          "use.ts": [
            'import * as L from "./a";',
            'export const f = async (L: any) => { L = await import("./other"); return L!.fn(); };',
            "export const g = () => L!.fn();",
            "export async function h() {",
            "  { const M = { fn: 1 }; M.valueOf(); }",
            '  const M = await import("./a");',
            "  return M.fn;",
            "}",
            "export function i(M: any) { return M.fn }",
            "",
          ].join("\n"),
        },
        scoped,
      ),
    ).toEqual(["use.ts:3", "use.ts:7"]);
  });

  it("files that can't be read or have a syntax error now", async () => {
    const files = {
      "a.ts": fnLib,
      "gone.ts": 'const m = await import("./a");\nm.fn();\n',
      "broken.ts": 'const m = await import("./a");\nm.fn();\n',
      ".codemap/config.json": '{ "autoIndex": false }\n',
    };
    await project.index(files);
    rmSync(join(project.root, "gone.ts"));
    writeFileSync(
      join(project.root, "broken.ts"),
      'const m = await import("./a");\nconst (\nm.fn();\n',
    );
    const run = await project.run([
      "rename",
      "fn",
      "go",
      "--define-in",
      "a.ts",
      "--yes",
      "--json",
    ]);
    expect(run.exitCode, run.out + run.err).toBe(0);
    expect(JSON.parse(run.out).skipped_uses).toEqual([
      { file_path: "broken.ts", line_start: 3 },
      { file_path: "gone.ts", line_start: 2 },
    ]);
  });

  it("members behind a nested namespace", async () => {
    expect(
      await renameAndList(
        {
          "a.ts": `${fnLib}export type T = 1;\n`,
          "b.ts":
            'export * as core from "./a";\nexport * as misc from "./c";\n',
          "c.ts": "export const fn = 1;\n",
          "z.ts": 'import * as z from "./a";\nexport { z };\n',
          "use.ts": [
            'import * as z from "./b";',
            'import { z as y } from "./z";',
            'import { core } from "./b";',
            "z.core.fn();",
            "y.fn();",
            "core.fn();",
            "z.misc.fn;",
            "const { fn } = core;",
            "export type F = typeof z.core.fn;",
            "",
          ].join("\n"),
        },
        scoped,
      ),
    ).toEqual([4, 5, 6, 8, 9].map((line) => `use.ts:${line}`));
  });

  it("members of a module object that is passed on", async () => {
    expect(
      await renameAndList(
        {
          "a.ts": fnLib,
          "use.ts":
            'import * as L from "./a";\n[L].map((lib) => lib.fn());\nexport const f = (lib: typeof L) => lib.fn();\n',
        },
        scoped,
      ),
    ).toEqual(["use.ts:2", "use.ts:3"]);
  });

  it("the place where a module object is stored", async () => {
    expect(
      await renameAndList(
        {
          "a.ts": fnLib,
          "other.ts": "export const x = 1;\n",
          "nested.ts": 'export * as core from "./a";\n',
          "api.ts": [
            'import * as L from "./a";',
            'import * as O from "./other";',
            'import * as N from "./nested";',
            'import { core } from "./nested";',
            "export const byKey = { m: L };",
            "export const short = {",
            "  L,",
            "  O,",
            "};",
            "export const list = [O, L];",
            "export const nested = { N };",
            "export const named = { core };",
            "export const copy = { ...L };",
            "export class Api { m = L; other = O }",
            "Object.assign(globalThis).m = L;",
            'export const lazy = { a: require("./a") };',
            'export const late = { a: await import("./a") };',
            "export default { L };",
            "",
          ].join("\n"),
          "use.ts":
            'import { byKey } from "./api";\nbyKey.m.fn();\nexport const own = { byKey };\n',
        },
        scoped,
      ),
    ).toEqual(
      [5, 7, 10, 11, 12, 13, 14, 15, 16, 17, 18].map(
        (line) => `api.ts:${line}`,
      ),
    );
  });

  it("a module object that its file only spreads or reads from another one", async () => {
    expect(
      await renameAndList(
        {
          "a.ts": fnLib,
          "nested.ts": 'export * as core from "./a";\n',
          "spread.ts":
            'import * as L from "./a";\nexport const copy = { ...L };\n',
          "member.ts":
            'import * as N from "./nested";\nexport const own = { m: N.core };\n',
        },
        scoped,
      ),
    ).toEqual(["member.ts:2", "spread.ts:2"]);
  });

  it("no place where a module object is only read", async () => {
    expect(
      await renameAndList(
        {
          "a.ts": `${fnLib}export const other = 1;\n`,
          "use.ts": [
            'import * as L from "./a";',
            "export const a = { x: L.other, y: Object.keys(L) };",
            "const { other } = L;",
            "export const b = [L.fn(), other];",
            "const M = L;",
            "export type T = { l: typeof L };",
            "export const c = M.other;",
            "",
          ].join("\n"),
        },
        scoped,
      ),
    ).toEqual([]);
  });

  for (const [layout, manifest] of [
    [
      "a custom condition",
      { exports: { ".": { acme: "./src/index.ts", default: "./dist/i.js" } } },
    ],
    ["one source file", { exports: "./src/index.ts" }],
    ["a build that is missing", { exports: "./dist/index.js" }],
    [
      "two source files",
      { exports: { ".": { a: "./src/index.ts", b: "./src/size.ts" } } },
    ],
    ["a pattern", { exports: { ".": "./src/index.ts", "./*": "./src/*.ts" } }],
    ["main only", { main: "./src/index.ts" }],
  ] as const) {
    it(`named imports of an own package whose manifest names ${layout}`, async () => {
      expect(
        await renameAndList(
          {
            "package.json": '{ "name": "root", "private": true }\n',
            "packages/common/package.json": JSON.stringify({
              name: "@acme/common",
              ...manifest,
            }),
            "packages/common/src/index.ts": 'export * from "./size";\n',
            "packages/common/src/size.ts": fnLib,
            "packages/common/src/own.ts":
              'import { fn } from "./size";\nfn();\n',
            "packages/other/package.json": JSON.stringify({
              name: "@acme/other",
              ...manifest,
            }),
            "packages/other/src/index.ts": "export const fn = 1;\n",
            "packages/app/package.json": '{ "name": "@acme/app" }\n',
            "packages/app/src/a.ts": [
              'import { fn } from "@acme/common";',
              "fn();",
              "export const x = { fn };",
              "export function inner(fn: number) {",
              "  return fn;",
              "}",
              "",
            ].join("\n"),
            "packages/app/src/alias.ts":
              'import { fn as size } from "@acme/common";\nsize();\n',
            "packages/app/src/named.ts": 'export { fn } from "@acme/common";\n',
            "packages/app/src/star.ts": 'export * from "@acme/common";\n',
            "packages/app/src/through.ts":
              'import { fn } from "./star";\nimport { fn as g } from "./named";\nfn(); g();\n',
            "packages/app/src/unrelated.ts":
              'import { fn } from "@acme/other";\nimport * as O from "@acme/other";\nfn; O.fn;\n',
          },
          ["fn", "go", "--define-in", "packages/common/src/size.ts"],
        ),
      ).toEqual(
        [
          "a.ts:1",
          "a.ts:2",
          "a.ts:3",
          "alias.ts:1",
          "named.ts:1",
          "through.ts:1",
          "through.ts:2",
          "through.ts:3",
        ].map((place) => `packages/app/src/${place}`),
      );
      expect(
        project.read(["packages/common/src/own.ts"])[
          "packages/common/src/own.ts"
        ],
      ).toBe('import { go } from "./size";\ngo();\n');
    });
  }

  for (const [layout, setUp] of [
    ["linked in node_modules, with a build that Git ignores", ["dist"]],
    ["linked in node_modules, with a build that is indexed", []],
    ["copied to node_modules", ["dist", "copy"]],
  ] as const) {
    it(`uses of an own package that is ${layout}`, async () => {
      const ignored = setUp.filter((name) => name === "dist");
      const root = project.root;
      const app = "packages/app/src";
      const built = {
        "packages/lib/dist/bundle.js": "const fn = () => 1;\nexport { fn };\n",
        "packages/other/dist/bundle.js": "export const fn = 1;\n",
      };
      const files = {
        ".gitignore": ["node_modules", ...ignored, ""].join("\n"),
        ...(ignored.length === 0
          ? { ".codemap/config.json": '{ "excludeDirNames": [".git"] }\n' }
          : {}),
        "package.json": '{ "private": true, "workspaces": ["packages/*"] }\n',
        "packages/lib/package.json":
          '{ "name": "@me/lib", "main": "./dist/bundle.js" }\n',
        "packages/lib/src/index.ts": fnLib,
        "packages/other/package.json":
          '{ "name": "@me/other", "main": "./dist/bundle.js" }\n',
        "packages/other/src/index.ts": "export const other = 1;\n",
        ...built,
        [`${app}/a.test.ts`]:
          'import { fn } from "@me/lib";\ntest("x", () => fn);\n',
        [`${app}/barrel.ts`]: 'export * from "@me/lib";\n',
        [`${app}/dynamic.ts`]:
          'export const x = async () => (await import("@me/lib")).fn();\n',
        [`${app}/mock.test.ts`]:
          'vi.mock("@me/lib", () => ({\n  fn: 1,\n}));\n',
        [`${app}/named.ts`]: 'export { fn } from "@me/lib";\n',
        [`${app}/namespace.ts`]:
          'import * as L from "@me/lib";\nL.fn();\nexport const api = { L };\n',
        [`${app}/other.ts`]:
          'import { fn } from "@me/other";\nimport * as O from "@me/other";\nfn; O.fn;\nexport const o = { O };\n',
        [`${app}/required.cjs`]: 'const lib = require("@me/lib");\nlib.fn();\n',
        [`${app}/through.ts`]: 'import { fn } from "./barrel";\nfn();\n',
      };
      Bun.spawnSync(["git", "init", "-q"], { cwd: root });
      mkdirSync(join(root, "node_modules/@me"), { recursive: true });
      for (const name of ["lib", "other"]) {
        const link = join(root, "node_modules/@me", name);
        if (setUp.some((part) => part === "copy")) {
          mkdirSync(join(link, "dist"), { recursive: true });
          writeFileSync(
            join(link, "package.json"),
            `{ "name": "@me/${name}", "main": "./dist/bundle.js" }\n`,
          );
          writeFileSync(join(link, "dist/bundle.js"), "export const fn = 1;\n");
        } else {
          symlinkSync(join("../../packages", name), link, "junction");
        }
      }
      expect(
        await renameAndList(files, [
          "fn",
          "go",
          "--define-in",
          "packages/lib/src/index.ts",
        ]),
      ).toEqual(
        [
          "a.test.ts:1",
          "a.test.ts:2",
          "dynamic.ts:1",
          "mock.test.ts:2",
          "named.ts:1",
          "namespace.ts:2",
          "namespace.ts:3",
          "required.cjs:2",
          "through.ts:1",
          "through.ts:2",
        ].map((place) => `${app}/${place}`),
      );
      const indexed = await project.run([
        "query",
        "--json",
        "SELECT count(*) AS n FROM files WHERE path LIKE '%/dist/%'",
      ]);
      expect(JSON.parse(indexed.out)).toEqual([
        { n: ignored.length === 0 ? 2 : 0 },
      ]);
      expect(project.read(Object.keys(built))).toEqual(built);
    });
  }

  it("uses of an own package that `include` leaves out", async () => {
    expect(
      await renameAndList(
        {
          ".codemap/config.json": '{ "include": ["**/*.ts"] }\n',
          "package.json": '{ "private": true, "workspaces": ["packages/*"] }\n',
          "packages/lib/package.json":
            '{ "name": "@me/lib", "main": "dist/bundle.js" }\n',
          "packages/lib/src/index.ts": fnLib,
          "packages/app/use.ts": 'import { fn } from "@me/lib";\nfn();\n',
        },
        ["fn", "go", "--define-in", "packages/lib/src/index.ts"],
      ),
    ).toEqual(["packages/app/use.ts:1", "packages/app/use.ts:2"]);
  });

  it("uses of a package inside a package with the same name", async () => {
    const manifest = '{ "name": "own", "main": "./dist/index.js" }\n';
    expect(
      await renameAndList(
        {
          "package.json": manifest,
          "src/index.ts": "export const other = 1;\n",
          "nested/package.json": manifest,
          "nested/src/index.ts": fnLib,
          "nested/use.ts": 'import * as lib from "own";\nlib.fn();\n',
        },
        ["fn", "go", "--define-in", "nested/src/index.ts"],
      ),
    ).toEqual(["nested/use.ts:2"]);
  });

  it("only what an unbuilt package entry can hold", async () => {
    expect(
      await renameAndList(
        {
          "package.json": JSON.stringify({
            name: "own",
            exports: {
              ".": { source: "./a.ts", default: "./dist/a-bundle.js" },
              "./other": {
                source: "./other.ts",
                default: "./dist/other-bundle.js",
              },
            },
          }),
          "a.ts": fnLib,
          "other.ts": fnLib,
          "use.ts":
            'import * as a from "own";\nimport * as o from "own/other";\na.fn();\no.fn();\n',
        },
        scoped,
      ),
    ).toEqual(["use.ts:3"]);
  });

  it("nothing for a local variable", async () => {
    expect(
      await renameAndList(
        {
          "package.json": '{ "name": "own" }\n',
          "a.ts":
            'import * as o from "own/x";\nexport function f(input: number) { return o.input + input }\n',
        },
        ["input", "value"],
      ),
    ).toEqual([]);
  });

  it("imports of the project's own package that do not resolve", async () => {
    expect(
      await renameAndList(
        {
          "package.json": '{ "name": "own" }\n',
          "a.ts": fnLib,
          "use.ts":
            'import * as z from "own/mini";\nimport { fn } from "own";\nimport { fn as g } from "foreign";\nz.fn(); fn(); g();\n',
        },
        scoped,
      ),
    ).toEqual(["use.ts:2", "use.ts:4"]);
  });

  it("declarations that extend the module", async () => {
    expect(
      await renameAndList(
        {
          "a.ts": "export interface Reg<S> { a: S }\n",
          "use.ts":
            'import type {} from "./a";\ndeclare module "./a" {\n  interface Reg<S> { b: S }\n}\n',
        },
        ["Reg", "Table", "--define-in", "a.ts"],
      ),
    ).toEqual(["use.ts:3"]);
  });

  it("a helper that returns the module", async () => {
    expect(
      await renameAndList(
        {
          "a.ts": fnLib,
          "use.ts": [
            "export async function a() { const { fn } = await load(); return fn(); }",
            "export const b = async () => (await loadLater()).fn();",
            'const load = () => import("./a");',
            "function loadLater() {",
            '  return import("./a");',
            "}",
            "",
          ].join("\n"),
        },
        scoped,
      ),
    ).toEqual(["use.ts:1", "use.ts:2"]);
  });

  it("the name of a parameter in JSDoc", async () => {
    expect(
      await renameAndList(
        {
          "a.ts":
            "/**\n * An item.\n * @param item one\n * @param {number} [item] two\n */\nexport function f(item: number) { return item }\n",
        },
        ["item", "el"],
      ),
    ).toEqual(["a.ts:3", "a.ts:4"]);
  });

  it("uses of a type that a script declares for every file", async () => {
    expect(
      await renameAndList(
        {
          "types.d.ts": "interface Env { a: 1 }\n",
          "use.ts": "export const env: Env = { a: 1 };\n",
        },
        ["Env", "Settings"],
      ),
    ).toEqual(["use.ts:1"]);
  });

  it("types in JSDoc", async () => {
    expect(
      await renameAndList(
        {
          "a.ts":
            "export type Rules = 1;\n/**\n * Rules in prose.\n * @param {Rules} r\n * @see Rules\n * @template {1} Rules\n */\nexport function f(r: Rules) { return r }\n",
        },
        ["Rules", "Policy"],
      ),
    ).toEqual(["a.ts:4", "a.ts:5", "a.ts:6"]);
  });

  it("places outside --in-file", async () => {
    expect(
      await renameAndList(
        {
          "src/a.ts": fnLib,
          "test/use.ts": 'import { fn } from "../src/a";\nfn();\n',
        },
        ["fn", "go", "--in-file", "./src"],
      ),
    ).toEqual(["test/use.ts:1", "test/use.ts:2"]);
  });

  it("files with a syntax error that contain the name", async () => {
    expect(
      await renameAndList(
        {
          "a.ts": fnLib,
          "use.ts": 'import { fn } from "./a";\nconst x = (\nfn(;\n',
        },
        scoped,
      ),
    ).toContain("use.ts:3");
  });

  it("nothing on the second pass of --until-empty", async () => {
    await project.index({
      "a.ts": fnLib,
      "use.ts": 'export const m = (await import("./a")).fn;\n',
    });
    const run = await project.run([
      "rename",
      "fn",
      "go",
      "--yes",
      "--json",
      "--until-empty",
    ]);
    expect(run.exitCode, run.out + run.err).toBe(0);
    expect(JSON.parse(run.out)).toMatchObject({
      applied: true,
      terminated_by: "empty",
      skipped_uses: [{ file_path: "use.ts", line_start: 1 }],
    });
  });
});

describe("a function used through a key of its module", () => {
  it("is listed, and no string is changed", async () => {
    const use = [
      'import * as L from "./lib";',
      'L["fn"]();',
      "L[`fn`]();",
      'L?.["fn"]();',
      'const key = "fn";',
      "L[key]();",
      'export const text = { fn: 1, key: "fn", more: L[0] };',
    ].join("\n");
    expect(
      await renameAndList({ "lib.ts": fnLib, "use.ts": use }, ["fn", "go"]),
    ).toEqual(["use.ts:2", "use.ts:3", "use.ts:4", "use.ts:6"]);
    expect(project.read(["use.ts"])).toEqual({ "use.ts": use });
  });
});
