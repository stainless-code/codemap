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

import type { ImpactResult } from "../application/impact-engine";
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

/** Each member call in a file, and the line of the member it leads to. */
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
      "8 a.save > ?",
      "8 any.save > ?",
      "10 s.save > ?",
      "11 s.save > ?",
      "12 s.save > ?",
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
    ]);
    const { via_base } = impact("save", "override.ts");
    expect(via_base).toEqual([
      { member: "Base.save", file_path: "src/store.ts", line_start: 2 },
    ]);
  });

  it("node lists callers through a base class after the direct ones", () => {
    write({
      "leaf.ts": [
        'import { Store } from "./store";',
        "export class Leaf extends Store { load() {} }",
        "export function zeta(l: Leaf) { l.load(); }",
        "export function alpha(s: Store) { s.load(); }",
      ].join("\n"),
    });
    const { neighborhood } = json<{
      neighborhood: { name: string; edge: string }[];
    }>("node", "load", "--in", "src/leaf.ts");
    expect(
      neighborhood
        .filter((row) => row.edge.startsWith("called"))
        .map((row) => `${row.edge} ${row.name}`),
    ).toEqual([
      "called_by zeta",
      "called_via_base alpha",
      "called_via_base byConst",
    ]);
  });

  it("says how many calls it can't tie to a definition", () => {
    const { possible_calls } = impact("save", "store.ts");
    expect(possible_calls).toEqual({ name: "*.save", count: 5 });
    expect(codemap("impact", "save", "--direction", "up")).toContain(
      "5 calls of *.save() could not be tied to a definition",
    );
    expect(impact("turn", "engine.ts").possible_calls).toBeUndefined();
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
});
