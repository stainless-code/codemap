import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { gitSpawnEnv } from "../application/audit-worktree";

const indexTs = join(import.meta.dir, "..", "index.ts");
let projectRoot: string;

beforeEach(() => {
  projectRoot = realpathSync(mkdtempSync(join(tmpdir(), "codemap-rename-")));
});

afterEach(() => {
  rmSync(projectRoot, { recursive: true, force: true });
});

async function runCli(args: string[]) {
  const proc = Bun.spawn([process.execPath, indexTs, ...args], {
    cwd: projectRoot,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...gitSpawnEnv(), CODEMAP_ROOT: projectRoot },
  });
  const [out, err, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, out, err };
}

async function indexProject(files: Record<string, string>) {
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(dirname(join(projectRoot, name)), { recursive: true });
    writeFileSync(join(projectRoot, name), body);
  }
  const index = await runCli(["--full"]);
  expect(index.exitCode, index.err).toBe(0);
}

function readFiles(names: string[]): Record<string, string> {
  return Object.fromEntries(
    names.map((name) => [name, readFileSync(join(projectRoot, name), "utf8")]),
  );
}

async function expectRename(opts: {
  before: Record<string, string>;
  args: string[];
  after: Record<string, string>;
}) {
  await indexProject(opts.before);
  const run = await runCli(["rename", ...opts.args, "--yes", "--json"]);
  expect(run.exitCode, run.out + run.err).toBe(0);
  expect(JSON.parse(run.out)).toMatchObject({ applied: true, conflicts: [] });
  expect(readFiles(Object.keys(opts.before))).toEqual({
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
      args: ["size", "count", "--define-in", "lib.ts"],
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
    await indexProject(files);
    const run = await runCli([
      "rename",
      "fn",
      "go",
      "--kind",
      "class",
      "--yes",
      "--json",
    ]);
    expect(JSON.parse(run.out)).toMatchObject({ applied: false });
    expect(readFiles(Object.keys(files))).toEqual(files);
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
