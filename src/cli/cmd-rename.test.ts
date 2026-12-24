import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { createRenameProject } from "../test-helpers/rename-project";

let project: ReturnType<typeof createRenameProject>;

beforeEach(() => {
  project = createRenameProject();
});

afterEach(() => {
  project.remove();
});

async function expectRename(opts: {
  before: Record<string, string>;
  args: string[];
  after: Record<string, string>;
}) {
  await project.index(opts.before);
  const run = await project.run(["rename", ...opts.args, "--yes", "--json"]);
  expect(run.exitCode, run.out + run.err).toBe(0);
  expect(JSON.parse(run.out)).toMatchObject({ applied: true, conflicts: [] });
  expect(project.read(Object.keys(opts.before))).toEqual({
    ...opts.before,
    ...opts.after,
  });
}

describe("codemap rename edits only the renamed symbol", () => {
  it("keeps the key of a shorthand property", async () => {
    await expectRename({
      before: {
        "lib.ts": "export const size = 3;\n",
        "use.ts":
          'import { size } from "./lib";\nexport const text = JSON.stringify({ size, a: { size } });\nexport const same = { size: size };\n',
      },
      args: ["size", "count", "--define-in", "lib.ts"],
      after: {
        "lib.ts": "export const count = 3;\n",
        "use.ts":
          'import { count } from "./lib";\nexport const text = JSON.stringify({ size: count, a: { size: count } });\nexport const same = { size: count };\n',
      },
    });
  });

  it("keeps the key of a destructured name", async () => {
    await expectRename({
      before: {
        "lib.ts": [
          "export function f(o: any) { const { size } = o; return size; }",
          "export function g(o: any) { const { size = 1, b: { size: c } } = o; return size + c; }",
          "export function h({ size }: any, [d]: any) { return size + d; }",
          "export const i = ({ a: { size = 2 } }: any) => size;",
          "export function j(xs: any[]) { for (const { size } of xs) return size; }",
          "export function k(o: any) { let size = 0; ({ size } = o); ({ size = 4 } = o); return { size }; }",
          "",
        ].join("\n"),
      },
      args: ["size", "count"],
      after: {
        "lib.ts": [
          "export function f(o: any) { const { size: count } = o; return count; }",
          "export function g(o: any) { const { size: count = 1, b: { size: c } } = o; return count + c; }",
          "export function h({ size: count }: any, [d]: any) { return count + d; }",
          "export const i = ({ a: { size: count = 2 } }: any) => count;",
          "export function j(xs: any[]) { for (const { size: count } of xs) return count; }",
          "export function k(o: any) { let count = 0; ({ size: count } = o); ({ size: count = 4 } = o); return { size: count }; }",
          "",
        ].join("\n"),
      },
    });
  });

  it("renames export and import lists without adding a key", async () => {
    await expectRename({
      before: {
        "lib.ts": "const size = 3;\nexport { size };\n",
        "index.ts": 'export { size } from "./lib";\n',
        "use.ts": 'import { size } from "./index";\nexport { size };\n',
      },
      args: ["size", "count", "--define-in", "lib.ts"],
      after: {
        "lib.ts": "const count = 3;\nexport { count };\n",
        "index.ts": 'export { count } from "./lib";\n',
        "use.ts": 'import { count } from "./index";\nexport { count };\n',
      },
    });
  });

  it("matches a whole name on a barrel line", async () => {
    await expectRename({
      before: {
        "lib.ts":
          "export function fnCore() { return 1 }\nexport function fn() { return 2 }\n",
        "index.ts": 'export { fnCore, fn } from "./lib";\n',
        "alias.ts": 'export { fnCore as fnX, fn as go2 } from "./lib";\n',
      },
      args: ["fn", "go", "--define-in", "lib.ts"],
      after: {
        "lib.ts":
          "export function fnCore() { return 1 }\nexport function go() { return 2 }\n",
        "index.ts": 'export { fnCore, go } from "./lib";\n',
        "alias.ts": 'export { fnCore as fnX, go as go2 } from "./lib";\n',
      },
    });
  });

  it("stops at a barrel that publishes the symbol under a name of its own", async () => {
    await expectRename({
      before: {
        "lib.ts": "export function fn() { return 1 }\n",
        "mid.ts": 'export { fn as other } from "./lib";\n',
        "index.ts": 'export { other as fn } from "./mid";\n',
        "use.ts": 'import { fn } from "./index";\nexport const a = fn();\n',
      },
      args: ["fn", "go", "--define-in", "lib.ts"],
      after: {
        "lib.ts": "export function go() { return 1 }\n",
        "mid.ts": 'export { go as other } from "./lib";\n',
      },
    });
  });

  it("leaves a default import with its own name alone", async () => {
    await expectRename({
      before: {
        "List.ts": "export default function List() { return null }\n",
        "index.ts": 'import UserList from "./List";\nexport { UserList };\n',
        "named.ts": 'export { default as List } from "./List";\n',
        "use.ts": 'import { List } from "./named";\nList();\n',
        "own.ts": 'import List from "./List";\nList();\n',
      },
      args: ["List", "Table", "--define-in", "List.ts"],
      after: { "List.ts": "export default function Table() { return null }\n" },
    });
  });

  it("renames a default export that is exported again under another name", async () => {
    await expectRename({
      before: {
        "en.ts": "function errorMap() { return 1 }\nexport default errorMap;\n",
        "errors.ts":
          'import defaultErrorMap from "./en";\nexport { defaultErrorMap };\n',
      },
      args: ["errorMap", "em", "--define-in", "en.ts"],
      after: { "en.ts": "function em() { return 1 }\nexport default em;\n" },
    });
  });

  it("does not rename members that share the name of a class", async () => {
    await expectRename({
      before: {
        "a.ts": [
          'export enum Kind { Zed = "Zed", Two = Zed }',
          "export class Zed { kind = Kind.Zed }",
          "export abstract class B { abstract Zed(): void; Yes() { return new Zed() } }",
          "export class C { Zed = 1; get Zed2() { return this.Zed } }",
          "",
        ].join("\n"),
      },
      args: ["Zed", "Yak", "--define-in", "a.ts"],
      after: {
        "a.ts": [
          'export enum Kind { Zed = "Zed", Two = Zed }',
          "export class Yak { kind = Kind.Zed }",
          "export abstract class B { abstract Zed(): void; Yes() { return new Yak() } }",
          "export class C { Zed = 1; get Zed2() { return this.Zed } }",
          "",
        ].join("\n"),
      },
    });
  });

  it("leaves names that only look like the symbol", async () => {
    const use = [
      'import { fn } from "./lib";',
      "export type Param = (fn: number) => typeof fn;",
      "export type Index = { [fn: string]: number };",
      "export type Tuple = [fn: number];",
      "export type Infer<X> = X extends (infer fn)[] ? fn : never;",
      'export type Mapped = { [fn in "a"]: fn };',
      'export type Other = typeof import("./other").fn;',
      "export const named = function fn(n: number): number { return n ? fn(0) : 1 };",
      "export const inline = [1].map(function (fn) { return fn });",
      "export const Class = class fn {};",
      "fn: for (;;) { break fn; }",
      "const other = 1;",
      "",
    ].join("\n");
    await expectRename({
      before: {
        "lib.ts": "export function fn() { return 1 }\n",
        "other.ts": "export function fn() { return 2 }\n",
        "use.ts": `${use}fn();\n`,
        "generic.ts":
          'import type { fn } from "./types";\nexport interface I<fn> { x: fn }\nexport const id = <fn,>(x: fn) => x;\n',
        "types.ts": "export type fn = string;\n",
        "exported.ts":
          'const x = 1;\nexport { x as fn };\nexport { fn as y } from "./other";\n',
      },
      args: ["fn", "go", "--define-in", "lib.ts"],
      after: {
        "lib.ts": "export function go() { return 1 }\n",
        "use.ts": `${use.replace("import { fn }", "import { go }")}go();\n`,
      },
    });
  });

  it("keeps a type parameter that shares the name of an imported type", async () => {
    await expectRename({
      before: {
        "lib.ts": "export type Out = string;\n",
        "use.ts": [
          'import type { Out } from "./lib";',
          "export interface Box<Out> { x: Out }",
          "export type Pair<Out = 1> = [Out];",
          "export const id = <Out,>(x: Out): Out => x;",
          "export function f<Out>(x: Out): Out { return x }",
          "export class K<Out> { x?: Out; m<Out>(): Out { return 1 as Out } }",
          "export const inner = [1].map(<Out,>(x: Out) => x as Out);",
          "export type Fn = <Out>(x: Out) => Out;",
          "export let y: Out;",
          "",
        ].join("\n"),
      },
      args: ["Out", "Res", "--define-in", "lib.ts"],
      after: {
        "lib.ts": "export type Res = string;\n",
        "use.ts": [
          'import type { Res } from "./lib";',
          "export interface Box<Out> { x: Out }",
          "export type Pair<Out = 1> = [Out];",
          "export const id = <Out,>(x: Out): Out => x;",
          "export function f<Out>(x: Out): Out { return x }",
          "export class K<Out> { x?: Out; m<Out>(): Out { return 1 as Out } }",
          "export const inner = [1].map(<Out,>(x: Out) => x as Out);",
          "export type Fn = <Out>(x: Out) => Out;",
          "export let y: Res;",
          "",
        ].join("\n"),
      },
    });
  });

  it("renames a parameter of an inline function, an accessor and a method", async () => {
    await expectRename({
      before: {
        "a.ts": [
          "export const a = [1].map(function (item) { return item + 1 });",
          "export const b = { set x(item: number) { Object.assign(this, { item }) } };",
          "export class C { m(item: number) { return item } }",
          "export const c = function item(n: number): number { return n ? item(0) : 1 };",
          "",
        ].join("\n"),
      },
      args: ["item", "el"],
      after: {
        "a.ts": [
          "export const a = [1].map(function (el) { return el + 1 });",
          "export const b = { set x(el: number) { Object.assign(this, { item: el }) } };",
          "export class C { m(el: number) { return el } }",
          "export const c = function item(n: number): number { return n ? item(0) : 1 };",
          "",
        ].join("\n"),
      },
    });
  });

  it("tells a type from a value with the same name", async () => {
    await expectRename({
      before: {
        "a.ts": [
          "export interface Box<Out> { m(Out: number): Out; n: Out }",
          "export type F<Out> = (Out: number) => Out;",
          "export type G<Out> = { new (Out: Out): Out; [Out: string]: Out };",
          "export type H<Out> = (Out: Out) => typeof Out;",
          "export function f<Out>(x: Out) { return function Out(): Out { return x } }",
          "export abstract class C<Out> { abstract m(Out: number): Out }",
          "",
        ].join("\n"),
      },
      args: ["Out", "Res", "--kind", "type-param"],
      after: {
        "a.ts": [
          "export interface Box<Res> { m(Out: number): Res; n: Res }",
          "export type F<Res> = (Out: number) => Res;",
          "export type G<Res> = { new (Out: Res): Res; [Out: string]: Res };",
          "export type H<Res> = (Out: Res) => typeof Out;",
          "export function f<Res>(x: Res) { return function Out(): Res { return x } }",
          "export abstract class C<Res> { abstract m(Out: number): Res }",
          "",
        ].join("\n"),
      },
    });
  });

  it("renames a local, not the function expression named like it", async () => {
    const inner = [
      "  const g = [1].map(function fn(n: number): unknown { return n ? fn : 0 });",
      "  const h = function fn(n: number): unknown { return n ? fn : 0 };",
      "  function deep() { return [2].map(function fn() { return fn }); }",
    ];
    await expectRename({
      before: {
        "a.ts": [
          "export function outer() {",
          "  const fn = 1;",
          ...inner,
          "  return [fn, g, h, deep];",
          "}",
          "",
        ].join("\n"),
      },
      args: ["fn", "go"],
      after: {
        "a.ts": [
          "export function outer() {",
          "  const go = 1;",
          ...inner,
          "  return [go, g, h, deep];",
          "}",
          "",
        ].join("\n"),
      },
    });
  });

  it("leaves parameters named like an import", async () => {
    const own = [
      "export const x = [1].map(function (fn) { return fn });",
      "export const y = { set v(fn: number) { Object.assign(this, { fn }) } };",
      "",
    ].join("\n");
    await expectRename({
      before: {
        "a.ts": "export function fn() {}\n",
        "b.ts": `import { fn } from "./a";\nfn();\n${own}`,
      },
      args: ["fn", "go", "--define-in", "a.ts"],
      after: {
        "a.ts": "export function go() {}\n",
        "b.ts": `import { go } from "./a";\ngo();\n${own}`,
      },
    });
  });

  it("leaves barrels and their consumers when re-exports are off", async () => {
    await expectRename({
      before: {
        "a.ts": "export const fn = 1;\n",
        "b.ts": 'export { fn } from "./a";\n',
        "c.ts": 'import { fn } from "./b";\nexport const u = fn;\n',
      },
      args: ["--params", "old=fn,new=go,include_re_exports=false"],
      after: { "a.ts": "export const go = 1;\n" },
    });
  });

  it("renames a name that a class member shares", async () => {
    await expectRename({
      before: {
        "a.ts": [
          "export const match = 1;",
          "export class A { match: typeof match = match; m(x = match) { return x } }",
          "export class B { get [match]() { return match } static { match; } }",
          "export class C { match() { return this.match } }",
          "",
        ].join("\n"),
      },
      args: ["match", "go"],
      after: {
        "a.ts": [
          "export const go = 1;",
          "export class A { match: typeof go = go; m(x = go) { return x } }",
          "export class B { get [go]() { return go } static { go; } }",
          "export class C { match() { return this.match } }",
          "",
        ].join("\n"),
      },
    });
  });

  it("renames a namespace that types use", async () => {
    await expectRename({
      before: {
        "a.ts": [
          "export namespace Api { export type E = 1; export interface I { a: 1 } }",
          "export class K implements Api.I { a = 1 as const }",
          "export interface J extends Api.I { b: 1 }",
          "export const f = <T extends 2 | Api.E>(x: T, y: Api.E): Api.E => y;",
          "export function g() { type Api = 3; let a: Api; return a!; }",
          "",
        ].join("\n"),
        "use.ts": 'import { Api } from "./a";\nexport type Q = Api.E[];\n',
      },
      args: ["Api", "Net", "--kind", "namespace"],
      after: {
        "a.ts": [
          "export namespace Net { export type E = 1; export interface I { a: 1 } }",
          "export class K implements Net.I { a = 1 as const }",
          "export interface J extends Net.I { b: 1 }",
          "export const f = <T extends 2 | Net.E>(x: T, y: Net.E): Net.E => y;",
          "export function g() { type Api = 3; let a: Api; return a!; }",
          "",
        ].join("\n"),
        "use.ts": 'import { Net } from "./a";\nexport type Q = Net.E[];\n',
      },
    });
  });

  it("renames a loop variable", async () => {
    await expectRename({
      before: {
        "a.ts":
          "const xs = [1];\nfor (const item of xs) { console.log(item); }\nfor (const item in xs) console.log({ item });\nfor (const [item, b] of [xs]) console.log(item, b);\n",
      },
      args: ["item", "el"],
      after: {
        "a.ts":
          "const xs = [1];\nfor (const el of xs) { console.log(el); }\nfor (const el in xs) console.log({ item: el });\nfor (const [el, b] of [xs]) console.log(el, b);\n",
      },
    });
  });

  it("renames a name that one file imports and exports", async () => {
    await expectRename({
      before: {
        "a.ts": "export type T = 1;\n",
        "both.ts":
          'import { T } from "./a";\nexport { T } from "./a";\nexport type U = T;\n',
        "local.ts": 'import { T } from "./a"; export { T };\n',
        "alias.ts": 'import { T as V } from "./a"; export { V as T };\n',
        "use.ts":
          'import { T } from "./both";\nimport { T as T2 } from "./local";\nimport { T as T3 } from "./alias";\nexport type W = [T, T2, T3];\n',
      },
      args: ["T", "New", "--define-in", "a.ts"],
      after: {
        "a.ts": "export type New = 1;\n",
        "both.ts":
          'import { New } from "./a";\nexport { New } from "./a";\nexport type U = New;\n',
        "local.ts": 'import { New } from "./a"; export { New };\n',
        "alias.ts": 'import { New as V } from "./a"; export { V as New };\n',
        "use.ts":
          'import { New } from "./both";\nimport { New as T2 } from "./local";\nimport { New as T3 } from "./alias";\nexport type W = [New, T2, T3];\n',
      },
    });
  });

  it("applies nothing when --kind does not match", async () => {
    const files = {
      "a.ts": "export function fn() {}\nfn();\n",
      "use.ts": 'import { fn } from "./a";\nfn();\n',
    };
    await project.index(files);
    const run = await project.run([
      "rename",
      "fn",
      "go",
      "--kind",
      "class",
      "--yes",
      "--json",
    ]);
    expect(run.exitCode).toBe(1);
    expect(JSON.parse(run.out).error).toContain('no class named "fn"');
    expect(project.read(Object.keys(files))).toEqual(files);
  });

  it("renames every declaration that shares the import when --kind names one", async () => {
    await expectRename({
      before: {
        "a.ts": "export const T = 1;\nexport interface T { a: 1 }\n",
        "use.ts": 'import { T } from "./a";\nexport const x: T = { a: T };\n',
      },
      args: ["T", "New", "--kind", "const"],
      after: {
        "a.ts": "export const New = 1;\nexport interface New { a: 1 }\n",
        "use.ts":
          'import { New } from "./a";\nexport const x: New = { a: New };\n',
      },
    });
  });

  it("leaves an aliased import of another symbol with the same name", async () => {
    await expectRename({
      before: {
        "types.ts": "export interface App { a: 1 }\n",
        "lib.ts":
          'import type { App as AppType } from "./types";\nexport class App { x?: AppType }\n',
      },
      args: ["App", "Core", "--define-in", "lib.ts"],
      after: {
        "lib.ts":
          'import type { App as AppType } from "./types";\nexport class Core { x?: AppType }\n',
      },
    });
  });

  it("does not touch a call to a package function with the same name", async () => {
    await expectRename({
      before: {
        "a.ts": "export function fn() {}\n",
        "pkg.ts": 'import { fn } from "some-package";\nfn();\n',
      },
      args: ["fn", "go"],
      after: { "a.ts": "export function go() {}\n" },
    });
  });

  it("renames a namespaced JSX tag only when the namespace holds the symbol", async () => {
    await expectRename({
      before: {
        "ui.tsx": "export function Panel() { return null }\n",
        "menu.tsx": "export const Menu = { Panel: () => null };\n",
        "use.tsx": [
          'import * as UI from "./ui";',
          'import { Menu } from "./menu";',
          "export const a = <UI.Panel><UI.Panel /></UI.Panel>;",
          "export const b = (",
          "  <UI.Panel>",
          "    <Menu.Panel></Menu.Panel>",
          "  </UI.Panel>",
          ");",
          "",
        ].join("\n"),
      },
      args: ["Panel", "Tile", "--define-in", "ui.tsx"],
      after: {
        "ui.tsx": "export function Tile() { return null }\n",
        "use.tsx": [
          'import * as UI from "./ui";',
          'import { Menu } from "./menu";',
          "export const a = <UI.Tile><UI.Tile /></UI.Tile>;",
          "export const b = (",
          "  <UI.Tile>",
          "    <Menu.Panel></Menu.Panel>",
          "  </UI.Tile>",
          ");",
          "",
        ].join("\n"),
      },
    });
  });
});

describe("the position of a definition is the position of its name", () => {
  const dec = "declare function Dec(..._: any[]): any;\n";

  it.each([
    ["a decorator on the line above", "@Dec\nclass Old {}\n"],
    ["a decorator call and a comment", "@Dec()\n// note\nclass Old {}\n"],
    ["a decorated abstract class", "@Dec\nabstract class Old {}\n"],
    ["decorators and export on their lines", "export\n@Dec\nclass Old {}\n"],
    ["export default on its own line", "export default\nclass Old {}\n"],
    ["a comment before the name of a class", "class /* a\n*/ Old {}\n"],
    ["a function name on the next line", "function\n  Old() {}\n"],
    ["an enum name on the next line", "enum\n  Old { A }\n"],
    ["a variable name on the next line", "export const\n  Old = 1;\n"],
  ])("renames with %s", async (_, body) => {
    await expectRename({
      before: { "a.ts": `${dec}${body}export type U = typeof Old;\n` },
      args: ["Old", "New"],
      after: {
        "a.ts": `${dec}${body}export type U = typeof Old;\n`.replaceAll(
          "Old",
          "New",
        ),
      },
    });
  });

  it("does not let one decorated class block the others", async () => {
    await expectRename({
      before: {
        "a.ts": `${dec}@Dec\nclass Old {}\nnew Old();\n`,
        "b.ts": "export class Old {}\n",
      },
      args: ["Old", "New"],
      after: {
        "a.ts": `${dec}@Dec\nclass New {}\nnew New();\n`,
        "b.ts": "export class New {}\n",
      },
    });
  });

  it("places decorated members on the line of their name", async () => {
    await project.index({
      "a.ts": `${dec}export class C {\n  @Dec\n  run() {}\n  @Dec()\n  // note\n  size = 1;\n}\n`,
    });
    const run = await project.run([
      "query",
      "--json",
      "SELECT name, line_start, name_line, name_column_start FROM symbols WHERE kind IN ('method','property') ORDER BY name_line",
    ]);
    expect(JSON.parse(run.out)).toEqual([
      { name: "run", line_start: 3, name_line: 4, name_column_start: 2 },
      { name: "size", line_start: 5, name_line: 7, name_column_start: 2 },
    ]);
  });
});

describe("--define-in names one definition", () => {
  const source = [
    "export const total = 1;",
    "export function f() {",
    "  const total = 2;",
    "  return total;",
    "}",
    "export const twice = total * 2;",
    "",
  ].join("\n");
  const files = {
    "a.ts": source,
    "b.ts": 'import { total } from "./a";\nexport const t = total;\n',
  };

  it("says which definitions fit instead of renaming all", async () => {
    await project.index(files);
    const run = await project.run([
      "rename",
      "total",
      "sum",
      "--define-in",
      "a.ts",
      "--yes",
      "--json",
    ]);
    expect(run.exitCode).toBe(1);
    expect(run.out).toContain("a.ts:1 (const), a.ts:3 (const)");
    expect(run.out).toContain("--define-line");
    expect(project.read(Object.keys(files))).toEqual(files);
  });

  it("renames the definition on the given line and its uses", async () => {
    await expectRename({
      before: files,
      args: ["total", "sum", "--define-in", "a.ts", "--define-line", "1"],
      after: {
        "a.ts": source
          .replace("const total = 1", "const sum = 1")
          .replace("= total * 2", "= sum * 2"),
        "b.ts": 'import { sum } from "./a";\nexport const t = sum;\n',
      },
    });
  });

  it("renames only the inner variable for its line", async () => {
    await expectRename({
      before: files,
      args: ["total", "sum", "--define-in", "a.ts", "--define-line", "3"],
      after: {
        "a.ts": source
          .replace("const total = 2", "const sum = 2")
          .replace("return total", "return sum"),
      },
    });
  });

  it("takes --kind when only one definition has that kind", async () => {
    await expectRename({
      before: {
        "a.ts":
          "export function size() {}\nexport const f = (size: number) => size;\n",
      },
      args: ["size", "len", "--define-in", "a.ts", "--kind", "function"],
      after: {
        "a.ts":
          "export function len() {}\nexport const f = (size: number) => size;\n",
      },
    });
  });

  it("refuses a line without a definition, and a line without a file", async () => {
    await project.index(files);
    const wrong = await project.run([
      "rename",
      "total",
      "sum",
      "--define-in",
      "a.ts",
      "--define-line",
      "2",
      "--yes",
      "--json",
    ]);
    expect(wrong.exitCode).toBe(1);
    expect(JSON.parse(wrong.out).error).toContain(
      'no symbol named "total" in a.ts on line 2',
    );
    const alone = await project.run([
      "rename",
      "total",
      "sum",
      "--define-line",
      "1",
      "--yes",
      "--json",
    ]);
    expect(alone.exitCode).toBe(1);
    expect(alone.out).toContain("--define-in");
    expect(project.read(Object.keys(files))).toEqual(files);
  });
});

describe("files that rename does not read", () => {
  it.each(["comp.vue", "comp.svelte", "docs/page.mdx"])(
    "lists the lines with the name in %s",
    async (file) => {
      const body = 'x\nimport { fn } from "./lib"; fn();\nfnord\n';
      await project.index({
        "lib.ts": "export function fn() {}\n",
        [file]: body,
        "node_modules/p/skip.vue": "fn\n",
      });
      const json = await project.run([
        "rename",
        "fn",
        "go",
        "--dry-run",
        "--json",
      ]);
      expect(JSON.parse(json.out).skipped_uses).toEqual([
        { file_path: file, line_start: 2 },
      ]);
      const text = await project.run(["rename", "fn", "go", "--yes"]);
      expect(text.out + text.err).toContain(`${file}:2`);
      expect(project.read(["lib.ts", file])).toEqual({
        "lib.ts": "export function go() {}\n",
        [file]: body,
      });
    },
  );

  it("does not list them for a name that no other file can see", async () => {
    await project.index({
      "lib.ts": "function fn() {}\nfn();\nexport const other = 1;\n",
      "comp.vue": "fn\n",
    });
    const run = await project.run([
      "rename",
      "fn",
      "go",
      "--dry-run",
      "--json",
    ]);
    expect(JSON.parse(run.out).skipped_uses ?? []).toEqual([]);
  });
});

describe("--define-in tells variables of sibling blocks apart", () => {
  const source = [
    "export function f(a: boolean) {",
    "  if (a) {",
    "    const column = 1;",
    "    return column;",
    "  }",
    "  if (!a) {",
    "    const column = 2;",
    "    return `${column}`;",
    "  }",
    "  switch (1) {",
    "    default:",
    "      let column = 3;",
    "      return column;",
    "  }",
    "}",
    "",
  ].join("\n");

  it("says which definitions fit", async () => {
    await project.index({ "a.ts": source });
    const run = await project.run([
      "rename",
      "column",
      "col",
      "--define-in",
      "a.ts",
      "--yes",
      "--json",
    ]);
    expect(run.exitCode).toBe(1);
    expect(run.out).toContain("a.ts:3 (const), a.ts:7 (const), a.ts:12 (let)");
    expect(project.read(["a.ts"])).toEqual({ "a.ts": source });
  });

  it.each([
    [3, ["const column = 1", "return column;\n  }\n  if"]],
    [7, ["const column = 2", "${column}"]],
    [12, ["let column = 3", "return column;\n  }\n}"]],
  ])("renames only the variable of line %s", async (line, edits) => {
    let after = source;
    for (const edit of edits) {
      after = after.replace(edit, edit.replace("column", "col"));
    }
    await expectRename({
      before: { "a.ts": source },
      args: [
        "column",
        "col",
        "--define-in",
        "a.ts",
        "--define-line",
        `${line}`,
      ],
      after: { "a.ts": after },
    });
  });

  it("keeps a block when the outer variable is renamed", async () => {
    const nested =
      "export function g() {\n  const id = 1;\n  {\n    const id = 2;\n    use(id);\n  }\n  return id;\n}\ndeclare function use(n: number): void;\n";
    await expectRename({
      before: { "a.ts": nested },
      args: ["id", "key", "--define-in", "a.ts", "--define-line", "2"],
      after: {
        "a.ts": nested
          .replace("const id = 1", "const key = 1")
          .replace("return id", "return key"),
      },
    });
  });
});

async function expectRefusal(
  files: Record<string, string>,
  args: string[],
  ...messages: string[]
) {
  await project.index(files);
  const run = await project.run(["rename", ...args, "--yes", "--json"]);
  expect(run.exitCode, run.out + run.err).toBe(1);
  const { error } = JSON.parse(run.out) as { error: string };
  for (const message of messages) expect(error).toContain(message);
  expect(project.read(Object.keys(files))).toEqual(files);
}

const lines = (...parts: string[]) => `${parts.join("\n")}\n`;

describe("--define-in and the variables of a `for` loop", () => {
  const loops = lines(
    "export function f() {",
    "  const i = 0;",
    "  for (let i = 1; i < 5; i++) {",
    "    console.log(i);",
    "  }",
    "  for (let i = 10, j = i; i < 15; i++) {",
    "    for (let i = 0; i < j; i++) console.log(() => i);",
    "    console.log(() => i);",
    "  }",
    "  return i;",
    "}",
  );

  it("asks which one is meant", async () => {
    await expectRefusal(
      { "a.ts": loops },
      ["i", "idx", "--define-in", "a.ts"],
      "a.ts:2 (const), a.ts:3 (let), a.ts:6 (let), a.ts:7 (let)",
    );
  });

  it.each([
    [2, [1, 9]],
    [3, [2, 3]],
    [6, [5, 7]],
    [7, [6]],
  ])("renames only the variable of line %s", async (line, changed) => {
    const after = loops
      .split("\n")
      .map((text, at) =>
        changed.includes(at) ? text.replaceAll(/\bi\b/g, "idx") : text,
      )
      .join("\n");
    await expectRename({
      before: { "a.ts": loops },
      args: ["i", "idx", "--define-in", "a.ts", "--define-line", `${line}`],
      after: { "a.ts": after },
    });
  });

  it("asks which one is meant when only loops declare the name", async () => {
    await expectRefusal(
      {
        "a.ts": lines(
          "for (let i = 0; i < 1; i++) console.log(i);",
          "for (let i = 0; i < 2; i++) console.log(i);",
        ),
      },
      ["i", "idx", "--define-in", "a.ts"],
      "a.ts:1 (let), a.ts:2 (let)",
    );
  });
});

describe("--define-line on one of two merged declarations", () => {
  const merged = lines(
    "export const Foo = 1;",
    "export type Foo = { a: number };",
    "export type Bar = string;",
    "export function f() {",
    "  const Foo = 2;",
    "  return Foo;",
    "}",
  );

  it.each([
    ["Bar", '"Bar" is already used at a.ts:3'],
    ["string", '"string" is a reserved word for types'],
  ])("checks both before it writes %s", async (name, message) => {
    await expectRefusal(
      { "a.ts": merged },
      ["Foo", name, "--define-in", "a.ts", "--define-line", "1"],
      message,
    );
  });

  it("leaves a block's declaration out of the checks with --kind", async () => {
    const source = lines(
      "export const x = 1;",
      "{ class x {} new x(); }",
      "export const y = x;",
    );
    await expectRename({
      before: { "a.ts": source },
      args: ["x", "string", "--define-in", "a.ts", "--kind", "const"],
      after: {
        "a.ts": lines(
          "export const string = 1;",
          "{ class x {} new x(); }",
          "export const y = string;",
        ),
      },
    });
  });
});

describe("a variable of a block whose name is also exported", () => {
  it("is renamed although an importer has the new name", async () => {
    const block = lines(
      "export const x = 1;",
      "{",
      "  const x = 2;",
      "  console.log(x);",
      "}",
    );
    await expectRename({
      before: {
        "a.ts": block,
        "b.ts": lines(
          'import { x } from "./a";',
          "const z = 99;",
          "export const y = x + z;",
        ),
      },
      args: ["x", "z", "--define-in", "a.ts", "--define-line", "3"],
      after: {
        "a.ts": block
          .replace("const x = 2", "const z = 2")
          .replace("log(x)", "log(z)"),
      },
    });
  });
});

describe("a file that only `export {}` makes a module", () => {
  it("keeps its private names out of the unread files", async () => {
    await project.index({
      "lib.ts": lines("function fn() {}", "fn();", "export {};"),
      "comp.vue": lines("<script>", "fn();", "</script>"),
    });
    const run = await project.run([
      "rename",
      "fn",
      "go",
      "--dry-run",
      "--json",
    ]);
    expect(run.exitCode, run.out + run.err).toBe(0);
    expect(JSON.parse(run.out).skipped_uses ?? []).toEqual([]);
  });

  it("is no global script that can take a name", async () => {
    await expectRename({
      before: {
        "global.ts": "function fn() {}\nfn();\n",
        "module.ts": lines("const go = 1;", "console.log(go);", "export {};"),
      },
      args: ["fn", "go"],
      after: { "global.ts": "function go() {}\ngo();\n" },
    });
  });
});
