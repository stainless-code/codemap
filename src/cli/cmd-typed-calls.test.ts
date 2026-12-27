import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ImpactResult } from "../application/impact-answer";
import type { CallPathHop } from "../application/trace-engine";

const indexTs = join(import.meta.dir, "..", "index.ts");
const LIMIT_MS = 120_000;

let root: string;

function codemap(...args: string[]): string {
  const proc = Bun.spawnSync([process.execPath, indexTs, ...args], {
    env: { ...process.env, CODEMAP_ROOT: root },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(
      `codemap ${args.join(" ")} exited ${proc.exitCode}: ${proc.stderr.toString()}`,
    );
  }
  return proc.stdout.toString();
}

const json = <T>(...args: string[]) => JSON.parse(codemap(...args)) as T;

const impact = (target: string, file: string, ...args: string[]) =>
  json<ImpactResult>(
    "impact",
    target,
    "--json",
    "--direction",
    "up",
    "--in",
    `src/${file}`,
    ...args,
  );

const callers = (target: string, file: string, depth = 1) =>
  impact(target, file, "--depth", String(depth))
    .matches.map(
      (m) => `${m.depth} ${m.edge} ${m.name} ${m.file_path.slice(4)}`,
    )
    .toSorted();

const targets = (file: string) =>
  json<{ line: number; call: string; target: string | null }[]>(
    "query",
    "--json",
    `SELECT c.line_start AS line, c.callee_name AS call,
            s.file_path || ':' || s.line_start AS target
     FROM calls c LEFT JOIN symbols s ON s.id = c.callee_symbol_id
     WHERE c.file_path = 'src/${file}' AND c.is_method_call = 1
     ORDER BY c.line_start, c.column_start`,
  ).map((r) => `${r.line} ${r.call} > ${r.target?.slice(4) ?? "?"}`);

const FILES: Record<string, string> = {
  "package.json": "{}",
  "store.ts": [
    'import { Engine } from "./engine";',
    "export class Base { save() {} static make() {} }",
    "export class Store extends Base {",
    "  engine = new Engine();",
    "  spare: Engine | null = null;",
    "  list: Engine[] = [];",
    "  get main(): Engine { return this.engine; }",
    "  load() {}",
    "  static load() {}",
    "}",
    "export const shared = new Store();",
    "export type Alias = Store;",
  ].join("\n"),
  "engine.ts": [
    "export class Part { turn() {} }",
    "export class Engine {",
    "  part = new Part();",
    "  start() {}",
    "}",
  ].join("\n"),
  "users.ts": [
    "export const IUsers = Symbol();",
    "export interface Reader { read(): void; }",
    "export interface IUsers extends Reader {",
    "  find(id: number): void;",
    "  onChange: () => void;",
    "  readonly nested: Reader;",
    "}",
    "export class Users implements IUsers {",
    "  read() {}",
    "  find() {}",
    "  onChange = () => {};",
    "  nested = this;",
    "}",
    "export class Admins extends Users { find() {} }",
  ].join("\n"),
  "index.ts":
    'export * from "./store";\nexport { Users as People, IUsers } from "./users";',
  "use.ts": [
    'import { Store, shared, type Alias } from "./index";',
    "export function byConst() { const s = new Store(); s.save(); s.load(); }",
    "export function byParam(s: Store, t?: Store | null) { s.save(); t?.save(); }",
    "export function byStatic() { Store.load(); Store.make(); }",
    "shared.save();",
    "export function chain(s: Store) { s.engine.start(); s.engine.part.turn(); s.main.start(); s.spare?.start(); }",
    "export function open(s: Store, list: Store[], a: Alias, any: any) {",
    "  s.missing(); s.list.push(); list.pop(); a.save(); any.save();",
    "}",
    "export function shadowed(s: Store) { if (s) { const s = { save() {} }; s.save(); } }",
    "export function own<Store>(s: Store) { s.save(); }",
    "export function guarded(s: Store) { const inner = (s: Alias) => s.save(); s.save(); return inner; }",
  ].join("\n"),
  "service.ts": [
    'import { IUsers, People } from "./index";',
    "export class Service {",
    "  private people: People;",
    "  constructor(private readonly users: IUsers, plain: IUsers) { plain.find(1); }",
    "  one() { this.users.find(1); this.users.read(); this.users.onChange(); }",
    "  two() { this.users.nested.read(); this.people.find(); }",
    "}",
    "export class Second { constructor(private people = new People()) { this.people.find(); } }",
  ].join("\n"),
};

function write(files: Record<string, string>): void {
  mkdirSync(join(root, "src"), { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    const folder = name === "package.json" ? root : join(root, "src");
    writeFileSync(join(folder, name), text);
  }
}

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "codemap-typed-calls-")));
  write(FILES);
  codemap("--full");
}, LIMIT_MS);

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("calls on an object", () => {
  it("lead to the member when the class is known", () => {
    expect(targets("use.ts").slice(0, 11)).toEqual([
      "2 s.save > store.ts:2",
      "2 s.load > store.ts:8",
      "3 s.save > store.ts:2",
      "3 t.save > store.ts:2",
      "4 Store.load > store.ts:9",
      "4 Store.make > store.ts:2",
      "5 shared.save > store.ts:2",
      "6 s.engine.start > engine.ts:4",
      "6 s.engine.part.turn > engine.ts:1",
      "6 s.main.start > engine.ts:4",
      "6 s.spare.start > engine.ts:4",
    ]);
  });

  it("lead to the member of an interface, not to a class that implements it", () => {
    expect(targets("service.ts")).toEqual([
      "4 plain.find > users.ts:4",
      "5 this.users.find > users.ts:4",
      "5 this.users.read > users.ts:2",
      "5 this.users.onChange > users.ts:5",
      "6 this.users.nested.read > users.ts:2",
      "6 this.people.find > users.ts:10",
      "8 this.people.find > users.ts:10",
    ]);
  });

  it("lead nowhere when the class is not certain", () => {
    expect(targets("use.ts").slice(11)).toEqual([
      "8 s.missing > ?",
      "8 s.list.push > ?",
      "8 list.pop > ?",
      "8 a.save > store.ts:2",
      "8 any.save > ?",
      "10 s.save > ?",
      "11 s.save > ?",
      "12 s.save > store.ts:2",
      "12 s.save > store.ts:2",
    ]);
  });
});

describe("impact", () => {
  it("lists callers through an object, also at the top level", () => {
    expect(callers("save", "store.ts")).toEqual([
      "1 called_by <module> use.ts",
      "1 called_by byConst use.ts",
      "1 called_by byParam use.ts",
      "1 called_by guarded use.ts",
      "1 called_by inner use.ts",
      "1 called_by open use.ts",
    ]);
    expect(callers("turn", "engine.ts")).toEqual(["1 called_by chain use.ts"]);
  });

  it("says which calls come through an interface or a base class", () => {
    expect(callers("find", "users.ts")).toEqual([
      "1 called_by constructor service.ts",
      "1 called_by constructor service.ts",
      "1 called_by one service.ts",
      "1 called_by two service.ts",
    ]);
    write({
      "override.ts": [
        'import { Store } from "./store";',
        "export class Cache extends Store { save() {} }",
      ].join("\n"),
    });
    expect(callers("save", "override.ts")).toEqual([
      "1 called_via_base <module> use.ts",
      "1 called_via_base byConst use.ts",
      "1 called_via_base byParam use.ts",
      "1 called_via_base guarded use.ts",
      "1 called_via_base inner use.ts",
      "1 called_via_base open use.ts",
    ]);
    const { base_members } = impact("save", "override.ts");
    expect(base_members).toEqual([
      { member: "Base.save", file_path: "src/store.ts", line_start: 2 },
    ]);
  });

  it("explore lists callers through a base class after the direct ones", () => {
    write({
      "leaf.ts": [
        'import { Store } from "./store";',
        "export class Leaf extends Store { load() {} }",
        "export function zeta(l: Leaf) { l.load(); }",
        "export function alpha(s: Store) { s.load(); }",
      ].join("\n"),
    });
    const { rows } = json<{
      rows: { name: string; edge: string }[];
    }>("explore", "load", "--in", "src/leaf.ts");
    expect(
      rows
        .filter((row) => row.edge.startsWith("called"))
        .map((row) => `${row.edge} ${row.name}`),
    ).toEqual([
      "called_by zeta",
      "called_via_base alpha",
      "called_via_base byConst",
    ]);
  });
});

describe("trace", () => {
  it("follows a call through an object", () => {
    const { path } = json<{ path: CallPathHop[] }>(
      "trace",
      "--from",
      "chain",
      "--to",
      "turn",
    );
    expect(path.map((hop) => `${hop.caller_name} ${hop.callee_name}`)).toEqual([
      "chain s.engine.part.turn",
    ]);
  });
});

describe("a class behind a namespace import", () => {
  it("is followed when the name means the import", () => {
    write({
      "namespace.ts": [
        'import * as lib from "./index";',
        'import * as outside from "outside";',
        "const store = new lib.Store();",
        "store.save();",
        "class Holder { people = new lib.People(); find() { this.people.find(); } }",
        "export function other(lib: any) { const s = new lib.Store(); s.save(); }",
        "export function missing() { const s = new lib.Nothing(); s.save(); }",
        "export function pack() { const s = new outside.Store(); s.save(); }",
      ].join("\n"),
    });
    expect(targets("namespace.ts")).toEqual([
      "3 lib.Store > store.ts:3",
      "4 store.save > store.ts:2",
      "5 lib.People > users.ts:8",
      "5 this.people.find > users.ts:10",
      "6 lib.Store > ?",
      "6 s.save > ?",
      "7 lib.Nothing > ?",
      "7 s.save > ?",
      "8 outside.Store > ?",
      "8 s.save > ?",
    ]);
  });
});

describe("a call on a new object", () => {
  it("leads to the member of its class", () => {
    write({
      "created.ts": [
        'import { Store } from "./index";',
        "export function direct() { new Store().save(); (new Store()).load(); }",
        "export function deeper() { new Store().engine.start(); new Store().main.part.turn(); }",
        "class Local { go() { return new Local().go(); } }",
        "export function other(Store: any) { new Store().save(); }",
        "export function result() { make().save(); new (make())().save(); }",
        "function make(): any {}",
      ].join("\n"),
    });
    expect(targets("created.ts")).toEqual([
      "2 new Store().save > store.ts:2",
      "2 new Store().load > store.ts:8",
      "3 new Store().engine.start > engine.ts:4",
      "3 new Store().main.part.turn > engine.ts:1",
      "4 new Local().go > created.ts:4",
      "5 new Store().save > ?",
      "6 make().save > ?",
      "6 new *().save > ?",
    ]);
    expect(callers("start", "engine.ts")).toContain(
      "1 called_by deeper created.ts",
    );
  });
});

const CONTAINER: Record<string, string> = {
  "di.ts": [
    "type Constructable<T = unknown> = new (...args: any[]) => T;",
    "type Abstract<T = unknown> = abstract new (...args: unknown[]) => T;",
    "export type Identifier<T = unknown> = Constructable<T> | Abstract<T>;",
    "export interface Newable<T> { new (...args: unknown[]): T }",
    "interface Box<T> { content: T }",
    "class Registry {",
    "  get<T>(type: Identifier<T>): T { return new (type as any)(); }",
    "  async load<T>(type: Newable<T>): Promise<T> { return new type(); }",
    "  open<T>(box: Box<T>): T { return box.content; }",
    "  find<T>(type: Identifier<T>, name: string): T | undefined;",
    "  find<T>(name: string): T | undefined;",
    "  find(): any {}",
    "}",
    "export const Shelf = new Registry();",
    "export function create<T>(type: new () => T): T { return new type(); }",
  ].join("\n"),
  "runner.ts": [
    "export class Runner {",
    "  static content = new Date();",
    "  run() {}",
    "  stop() {}",
    "}",
    "export function helper() {}",
    "export default class Main { boot() {} }",
  ].join("\n"),
  "barrel.ts": 'export * from "./runner";',
};

describe("a call on an object from a container", () => {
  it("leads to the class that the call gets", () => {
    write({
      ...CONTAINER,
      "contained.ts": [
        'import { Shelf, create } from "./di";',
        'import { Runner } from "./barrel";',
        "Shelf.get(Runner).run();",
        "const runner = Shelf.get(Runner);",
        "runner.stop();",
        "export async function later() { (await Shelf.load(Runner)).run(); }",
        "create(Runner).run();",
        "class Holder { runner = Shelf.get(Runner); go() { this.runner.run(); } }",
      ].join("\n"),
    });
    expect(targets("contained.ts")).toEqual([
      "3 Shelf.get > di.ts:7",
      "3 get().run > runner.ts:3",
      "4 Shelf.get > di.ts:7",
      "5 runner.stop > runner.ts:4",
      "6 Shelf.load > di.ts:8",
      "6 *.run > runner.ts:3",
      "7 create().run > runner.ts:3",
      "8 Shelf.get > di.ts:7",
      "8 this.runner.run > runner.ts:3",
    ]);
  });

  it("leads nowhere when no class is certain", () => {
    write({
      ...CONTAINER,
      "uncertain.ts": [
        'import { Shelf } from "./di";',
        'import { Runner } from "./runner";',
        'import { Container } from "outside";',
        "Shelf.open(Runner).run();",
        'Shelf.find(Runner, "a")?.run();',
        "Container.get(Runner).run();",
        "export function any(type: any) { Shelf.get(type).run(); }",
        "export function promise() { Shelf.load(Runner).run(); }",
      ].join("\n"),
    });
    expect(
      targets("uncertain.ts").filter((row) => row.includes("run")),
    ).toEqual([
      "4 open().run > ?",
      "5 find().run > ?",
      "6 get().run > ?",
      "7 get().run > ?",
      "8 load().run > ?",
    ]);
    expect(impact("run", "runner.ts").summary.terminated_by).toBe(
      "callers_may_be_missing",
    );
  });
});

describe("a module loaded with import()", () => {
  it("gives what an import of it gives", () => {
    write({
      ...CONTAINER,
      "loads.ts": [
        'import { Shelf } from "./di";',
        "export async function taken() {",
        '  const { Runner, helper } = await import("./barrel");',
        "  helper();",
        "  new Runner().run();",
        "  Shelf.get(Runner).run();",
        '  (await import("./runner")).helper();',
        '  const module = await import("./runner");',
        "  module.helper();",
        "  new module.default().boot();",
        '  const [{ Runner: R }, other] = await Promise.all([import("./runner"), import("./barrel")]);',
        "  new R().stop();",
        "  other.helper();",
        "}",
        'import("./runner").then((m) => m.helper());',
        'import("./runner").then(({ helper }) => helper());',
        'import("./runner").helper();',
        'import("./missing").then((m) => m.helper());',
      ].join("\n"),
    });
    const rows = json<{ line: number; call: string; target: string | null }[]>(
      "query",
      "--json",
      `SELECT c.line_start AS line, c.callee_name AS call,
              s.file_path || ':' || s.line_start AS target
       FROM calls c LEFT JOIN symbols s ON s.id = c.callee_symbol_id
       WHERE c.file_path = 'src/loads.ts' ORDER BY c.line_start, c.column_start`,
    ).map((r) => `${r.line} ${r.call} > ${r.target?.slice(4) ?? "?"}`);
    expect(rows).toEqual([
      "4 helper > runner.ts:6",
      "5 Runner > runner.ts:1",
      "5 new Runner().run > runner.ts:3",
      "6 Shelf.get > di.ts:7",
      "6 get().run > runner.ts:3",
      "7 *.helper > runner.ts:6",
      "9 module.helper > runner.ts:6",
      "10 module.default > runner.ts:7",
      "10 new *().boot > runner.ts:7",
      "11 Promise.all > ?",
      "12 R > runner.ts:1",
      "12 new R().stop > runner.ts:4",
      "13 other.helper > runner.ts:6",
      "15 *.then > ?",
      "15 m.helper > runner.ts:6",
      "16 *.then > ?",
      "16 helper > runner.ts:6",
      "17 *.helper > ?",
      "18 *.then > ?",
      "18 m.helper > ?",
    ]);
  });
});

describe("a call on an object that was taken out of another one", () => {
  it("leads to the class when the type of the object is known", () => {
    write({
      ...CONTAINER,
      "taken.ts": [
        'import { Shelf } from "./di";',
        'import { helper, Runner } from "./runner";',
        "interface Services { runner: Runner; more: { spare?: Runner | null } }",
        "type Alias = { runner: Runner };",
        "async function services() {",
        '  const { default: Main } = await import("./runner");',
        "  const main = Shelf.get(Main);",
        "  return { runner: Shelf.get(Runner), main, helper, made: new Main() };",
        "}",
        "declare function annotated(): Promise<Services>;",
        "export async function byResult() {",
        "  const { runner, main: renamed, made } = await services();",
        "  runner.run(); renamed.boot(); made.boot();",
        "  (await services()).helper();",
        "  const { more: { spare } } = await annotated();",
        "  spare?.stop();",
        "}",
        "export function byAnnotation(s: Services, { runner }: Alias) {",
        "  const { runner: mine } = s;",
        "  mine.run(); s.more.spare?.run(); runner.stop();",
        "}",
        "const fixed = { runner: new Runner(), deep: { runner: new Runner() } } as const;",
        "fixed.runner.run(); fixed.deep.runner.stop();",
        "(fixed as any as Alias).runner.run();",
      ].join("\n"),
    });
    expect(
      targets("taken.ts").filter((row) => /run|stop|boot|helper/.test(row)),
    ).toEqual([
      "13 runner.run > runner.ts:3",
      "13 renamed.boot > runner.ts:7",
      "13 made.boot > runner.ts:7",
      "14 *.helper > runner.ts:6",
      "16 spare.stop > runner.ts:4",
      "20 mine.run > runner.ts:3",
      "20 s.more.spare.run > runner.ts:3",
      "20 runner.stop > runner.ts:4",
      "23 fixed.runner.run > runner.ts:3",
      "23 fixed.deep.runner.stop > runner.ts:4",
      "24 *.runner.run > runner.ts:3",
    ]);
  });

  it("leads nowhere when the type can be another one", () => {
    write({
      ...CONTAINER,
      "open.ts": [
        'import { Runner } from "./runner";',
        "class Other { run() {} }",
        "const extra: any = {};",
        "function either(a: boolean) {",
        "  if (a) return { runner: new Runner() };",
        "  return { runner: new Other() };",
        "}",
        "either(true).runner.run();",
        "function spread() { return { runner: new Runner(), ...extra }; }",
        "spread().runner.run();",
        "function* many() { return { runner: new Runner() }; }",
        "many().runner.run();",
        "function own<Runner>(): Runner { return null as any; }",
        "own().run();",
        "function twice() {",
        "  { const r = new Runner(); r.stop(); }",
        "  { const r = new Other(); return r; }",
        "}",
        "twice().run();",
        "function given(runner: string) { return { runner }; }",
        "const runner = new Runner();",
        "given(runner.toString()).runner.run();",
        "const { runner: fallback = new Other(), ...rest } = { runner: new Runner() };",
        "fallback.run(); rest.runner.run();",
        "function over(a: string): Runner;",
        "function over(a: number): Other;",
        "function over(): any { return new Runner(); }",
        "over(1).run();",
        "class Many {",
        "  get(a: string): Runner;",
        "  get(a: number): Other;",
        "  get(a: any): Runner { return new Runner(); }",
        "}",
        "new Many().get(1).run();",
        "function loop() { return loop(); }",
        "loop().run();",
        "const left = right.runner; const right = left.runner;",
        "left.run();",
      ].join("\n"),
    });
    const found = targets("open.ts").filter((row) => /\.run >/.test(row));
    expect(found).toHaveLength(12);
    expect(found.filter((row) => !row.endsWith("> ?"))).toEqual([]);
  });
});

describe("a call on an object with some of the members of a type", () => {
  it("leads to the class, unless another type adds to it", () => {
    write({
      "some.ts": [
        "export class Some {",
        "  has(): void {}",
        "  stop(): void {}",
        "}",
        "export interface Context { some: Some; other: number }",
      ].join("\n"),
      "uses-some.ts": [
        'import type { Context, Some } from "./some";',
        'type Has = Pick<Some, "has">;',
        'export function pick(a: Pick<Some, "has">) { a.has(); }',
        'export function omit(b: Omit<Some, "stop">) { b.has(); }',
        "export function partial(c: Partial<Some>) { c.has?.(); }",
        "export function named(d: Has) { d.has(); }",
        'export function nested(e: Readonly<Pick<Some, "has">> | null) { e?.has(); }',
        'export function taken(f: Pick<Context, "some">) { const { some } = f; some.has(); }',
        'export function changed(g: Omit<Some, "has"> & { has(): void }) { g.has(); }',
        'export function generic<T extends Some>(h: Pick<T, "has">) { h.has(); }',
        'export function more(i: Pick<Context, "some"> & { id: string; then(): void }) { i.some.has(); }',
        'type More = Some & { "stop"(): void };',
        "export async function promised(j: Promise<More>) { (await j).has(); (await j).stop(); }",
        "export function two(k: Some & Context) { k.has(); }",
        "export function open(l: Some & { [key: string]: unknown }) { l.has(); }",
        "export async function thenable(m: Some & { then(): void }) { (await m).has(); }",
      ].join("\n"),
    });
    expect(targets("uses-some.ts")).toEqual([
      "3 a.has > some.ts:2",
      "4 b.has > some.ts:2",
      "5 c.has > some.ts:2",
      "6 d.has > some.ts:2",
      "7 e.has > some.ts:2",
      "8 some.has > some.ts:2",
      "9 g.has > ?",
      "10 h.has > ?",
      "11 i.some.has > some.ts:2",
      "13 *.has > some.ts:2",
      "13 *.stop > ?",
      "14 k.has > ?",
      "15 l.has > ?",
      "16 *.has > ?",
    ]);
    expect(
      json<{ line_start: number }[]>(
        "query",
        "--json",
        "--recipe",
        "find-symbol-references",
        "--params",
        "name=has,file_path=src/some.ts",
      ).map(({ line_start }) => line_start),
    ).toEqual([3, 4, 5, 6, 7, 8, 11, 13]);
  });
});

describe("a method that returns such an object", () => {
  it("has its type for the callers", () => {
    write({
      ...CONTAINER,
      "methods.ts": [
        'import { Shelf } from "./di";',
        'import type { Runner } from "./runner";',
        "export class Users {",
        "  private async runner() {",
        '    const { Runner } = await import("./runner");',
        "    return Shelf.get(Runner);",
        "  }",
        "  #spare = this.runner();",
        "  async remove() {",
        "    const runner = await this.runner();",
        "    runner.run();",
        "    (await this.runner()).stop();",
        "    (await this.#spare).run();",
        "    this.runner().then((r) => r.stop());",
        "  }",
        "  chain() { return this; }",
        "  again(): this { return this; }",
        "}",
        "export class More extends Users { own() {} }",
        "new More().chain().again().own();",
      ].join("\n"),
    });
    expect(callers("run", "runner.ts")).toContain(
      "1 called_by remove methods.ts",
    );
    expect(
      targets("methods.ts").filter((row) => /run >|stop|own/.test(row)),
    ).toEqual([
      "11 runner.run > runner.ts:3",
      "12 *.stop > runner.ts:4",
      "13 *.run > runner.ts:3",
      "14 r.stop > runner.ts:4",
      "20 again().own > methods.ts:19",
    ]);
  });
});

describe("the signatures of an interface member", () => {
  it("count as one member", () => {
    write({
      "overloads.ts": [
        "export interface Finder { find(id: number): void; }",
        "export interface Finder {",
        "  find(id: string): void;",
        "  find(id: string, limit: number): void;",
        "}",
        "export class Index implements Finder { find() {} }",
        "export function first(f: Finder) { f.find(1); }",
        'export function second(f: Finder) { f.find("a"); }',
      ].join("\n"),
      "far.ts": [
        'import type { Finder } from "./overloads";',
        "export class Far implements Finder { find() {} }",
      ].join("\n"),
    });
    const both = (edge: string) => [
      `1 ${edge} first overloads.ts`,
      `1 ${edge} second overloads.ts`,
    ];
    expect(callers("find", "overloads.ts")).toEqual(both("called_by"));
    expect(callers("find", "far.ts")).toEqual(both("called_via_base"));
  });
});

describe("a call stays without a target", () => {
  it("when what it is called on settles to something else", () => {
    write({
      "thenable.ts": [
        "export class Runner { run() {} }",
        "export class Box {",
        "  then(done: (runner: Runner) => void) { done(new Runner()); }",
        "  run() {}",
        "}",
        "export async function waits(box: Box, plain: Runner) {",
        "  new Box().then((it) => it.run());",
        "  (await box).run();",
        "  const settled = await new Box(); settled.run();",
        "  (await plain).run();",
        "}",
      ].join("\n"),
    });
    expect(
      targets("thenable.ts").filter((row) => row.includes("run >")),
    ).toEqual([
      "7 it.run > ?",
      "8 *.run > ?",
      "9 settled.run > ?",
      "10 *.run > thenable.ts:1",
    ]);
  });

  it("when a method with several signatures returned its object", () => {
    write({
      "signatures.ts": [
        "export class Runner { run() {} }",
        "export class Other { run() {} }",
        "export interface Box { get(id: string): Runner; }",
        "export interface Box { get(id: number): Other; one(): Runner; }",
        "export function takes(box: Box) {",
        "  box.get(1).run();",
        "  box.one().run();",
        "}",
      ].join("\n"),
    });
    expect(
      targets("signatures.ts").filter((row) => row.includes("run >")),
    ).toEqual(["6 get().run > ?", "7 one().run > signatures.ts:1"]);
  });
});

describe("an updated index", () => {
  it(
    "equals a rebuilt one, also when only a type on the way changes",
    () => {
      const graph = () =>
        json(
          "query",
          "--json",
          `SELECT c.file_path, c.line_start, c.column_start, c.callee_name,
                  c.callee_resolution_kind, s.file_path AS target, s.line_start AS target_line
           FROM calls c LEFT JOIN symbols s ON s.id = c.callee_symbol_id
           ORDER BY 1, 2, 3, 4`,
        );
      const edits: [string, string, string][] = [
        ["engine.ts", "export class Part", "\nexport class Part"],
        ["engine.ts", "turn() {}", "spin() {}"],
        ["engine.ts", "part = new Part()", "part: unknown"],
        ["store.ts", "engine = new Engine()", "engine: unknown"],
        ["store.ts", "extends Base", ""],
        ["index.ts", 'export * from "./store";', ""],
        ["users.ts", "extends Reader", ""],
        ["store.ts", "class Store", "class Shop"],
        ["users.ts", "nested: Reader", "nested: string"],
      ];
      for (const [name, from, to] of edits) {
        const text = FILES[name]!;
        expect(text).toContain(from);
        for (const next of [text.replace(from, to), text]) {
          write({ [name]: next });
          const updated = graph();
          codemap("--full");
          expect(updated).toEqual(graph());
        }
      }
    },
    LIMIT_MS,
  );

  it(
    "equals a rebuilt one when a file changes that gives the object",
    () => {
      const callsOf = () =>
        [...targets("caller.ts"), ...targets("loader.ts")].join("\n");
      const files: Record<string, string> = {
        ...CONTAINER,
        "other.ts": "export class Runner { run() {} }",
        "services.ts": [
          'import { Shelf } from "./di";',
          'import { Runner } from "./runner";',
          "export async function services() {",
          "  const runner = Shelf.get(Runner);",
          "  return { runner };",
          "}",
          "export class Users {",
          "  async runner() {",
          '    const { Runner } = await import("./runner");',
          "    return Shelf.get(Runner);",
          "  }",
          "}",
        ].join("\n"),
        "caller.ts": [
          'import { services, Users } from "./services";',
          "export async function call(users: Users) {",
          "  const { runner } = await services();",
          "  runner.run();",
          "  (await users.runner()).run();",
          "}",
        ].join("\n"),
        "loader.ts":
          'const loaded = await import("./barrel");\nnew loaded.Runner().run();',
      };
      const edits: [string, string, string][] = [
        ["services.ts", "Shelf.get(Runner);\n  return", "null;\n  return"],
        ["services.ts", 'import("./runner")', 'import("./other")'],
        [
          "services.ts",
          "return { runner }",
          "return { runner, ...({} as any) }",
        ],
        ["services.ts", "async runner()", "async runner(): Promise<any>"],
        ["di.ts", "get<T>(type: Identifier<T>): T", "get(type: any): any"],
        ["di.ts", "=> T;", "=> string;"],
        ["di.ts", "const Shelf", "const Shelf: any"],
        ["runner.ts", "run() {}", "walk() {}"],
        ["runner.ts", "export class Runner", "\nexport class Runner"],
        ["barrel.ts", "./runner", "./other"],
      ];
      write(files);
      codemap("--full");
      const before = callsOf();
      expect(before).not.toContain("?");
      for (const [name, from, to] of edits) {
        const text = files[name]!;
        expect(text).toContain(from);
        for (const next of [text.replace(from, to), text]) {
          write({ [name]: next });
          const updated = callsOf();
          codemap("--full");
          expect(updated).toBe(callsOf());
          expect(updated === before).toBe(next === text);
        }
      }
    },
    LIMIT_MS,
  );

  it("follows a call to an export that is written after it", () => {
    write({
      ...CONTAINER,
      "late.ts": "export const early = 1;",
      "lazy.ts": [
        'import { early } from "./late";',
        "export async function lazy() {",
        '  const { added: renamed } = await import("./late");',
        "  renamed(early);",
        '  return { added: (await import("./late")).added };',
        "}",
      ].join("\n"),
      "whole.ts": [
        'import * as late from "./late";',
        "const { Added: Renamed } = late;",
        "new Renamed().go();",
      ].join("\n"),
      "beyond.ts": [
        'import { early } from "./late";',
        'import { lazy } from "./lazy";',
        "export async function beyond() { (await lazy()).added(early); }",
      ].join("\n"),
    });
    const calls = () =>
      json<{ call: string; line: number | null }[]>(
        "query",
        "--json",
        `SELECT c.callee_name AS call, s.line_start AS line
         FROM calls c LEFT JOIN symbols s
           ON s.id = c.callee_symbol_id AND s.file_path = 'src/late.ts'
         WHERE c.file_path IN ('src/lazy.ts', 'src/whole.ts', 'src/beyond.ts')
           AND c.callee_name IN ('renamed', 'new Renamed().go', '*.added')
         ORDER BY c.file_path`,
      ).map(({ call, line }) => `${call} ${line}`);
    expect(calls()).toEqual([
      "*.added null",
      "renamed null",
      "new Renamed().go null",
    ]);
    write({
      "late.ts":
        "export const early = 1;\nexport function added(n: number) {}\nexport class Added { go() {} }",
    });
    const updated = calls();
    expect(updated).toEqual(["*.added 2", "renamed 2", "new Renamed().go 3"]);
    codemap("--full");
    expect(calls()).toEqual(updated);
  });
});
