import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ImpactResult } from "../application/impact-engine";
import type { CallPathHop, Neighbour } from "../application/trace-engine";

const indexTs = join(import.meta.dir, "..", "index.ts");
const LIMIT_MS = 60_000;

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

const impact = (target: string, direction: string, ...args: string[]) =>
  json<ImpactResult>(
    "impact",
    target,
    "--json",
    "--direction",
    direction,
    ...args,
  );

const callers = (target: string, file: string, ...args: string[]) =>
  impact(target, "up", "--in", `src/${file}`, "--depth", "1", ...args)
    .matches.filter((m) => m.edge === "called_by")
    .map((m) => `${m.name} ${m.file_path.slice(4)}:${m.line_start}`)
    .toSorted();

const callees = (target: string, file: string, depth: number) =>
  impact(
    target,
    "down",
    "--in",
    `src/${file}`,
    "--depth",
    String(depth),
  ).matches.map((m) => `${m.depth} ${m.edge} ${m.name}`);

/** Each call through `this` or `super` in a file, and the member it leads to. */
const targets = (file: string) =>
  json<{ line: number; call: string; target: string | null }[]>(
    "query",
    "--json",
    `SELECT c.line_start AS line, c.callee_name AS call,
            s.file_path || ':' || s.line_start AS target
     FROM calls c LEFT JOIN symbols s ON s.id = c.callee_symbol_id
     WHERE c.file_path = 'src/${file}' AND (c.callee_name GLOB 'this.*' OR c.callee_name GLOB 'super.*')
     ORDER BY c.line_start, c.column_start`,
  ).map((r) => `${r.line} ${r.call} > ${r.target?.slice(4) ?? "?"}`);

const trace = (from: string, to: string) =>
  json<{
    path: CallPathHop[];
    snippets: { name: string; file_path: string; line_start: number }[];
  }>("trace", "--from", from, "--to", to);

const neighbors = (command: "explore" | "node", name: string) =>
  Object.values(json<Record<string, unknown>>(command, name))
    .flatMap((value) => (Array.isArray(value) ? value : []))
    .filter((row: Neighbour) => /^(called_by|calls)$/.test(row.edge))
    .map((row) => `${row.edge} ${row.name}`);

const FILES: Record<string, string> = {
  "port.ts": [
    "export abstract class Port {",
    "  abstract transmit(): void;",
    "}",
    "export const ports: Port[] = [];",
  ].join("\n"),
  "cable.ts": [
    'import { Port } from "./port";',
    "export class Cable extends Port {",
    "  transmit() { pulse(); }",
    "}",
    "function pulse() {}",
  ].join("\n"),
  "sender.ts": [
    'import { ports } from "./port";',
    "export function send() {",
    "  const { transmit } = ports[0]!;",
    "  transmit();",
    "}",
  ].join("\n"),
  "package.json": "{}",
  "base.ts": [
    "export abstract class Root {",
    "  boot() {}",
    "  static make() {}",
    "  protected abstract flush(): void;",
    "  abstract get size(): number;",
    "  protected abstract hook: () => void;",
    "  stop() { this.flush(); this.hook(); }",
    "}",
    "export class Middle extends Root {",
    "  flush() { leaf(); }",
    "  get size() { return 1; }",
    "  hook = () => {};",
    "  save(x: string): void;",
    "  save(x: number): void;",
    "  save(x: unknown) { this.flush(); }",
    "}",
    "export function leaf() {}",
  ].join("\n"),
  "barrel.ts": 'export { Middle as Parent } from "./base";',
  "store.ts": [
    'import { Parent } from "./barrel";',
    "export class Store extends Parent {",
    "  run() {",
    "    this.save(1);",
    "    [1].map(() => this.boot());",
    "    function own(this: unknown) { this.save(); }",
    "    const box = { save() { this.run(); }, run: () => this.load() };",
    "    return [own, box, function () { this.save(); }];",
    "  }",
    "  flush() { super.flush(); }",
    "  load = async () => { this.flush(); };",
    "  static make() { super.make(); this.of(); this.run(); }",
    "  static of() {}",
    "  of() {}",
    "  both() { this.of(); this.make(); this.missing(); }",
    "}",
  ].join("\n"),
  "odd.ts": [
    'import { outside } from "somewhere";',
    "export class Secret {",
    "  #open() {}",
    "  open() { this.#open(); }",
    "  again() { this.open(); }",
    "}",
    "export class Unknown extends outside.Base {",
    "  own() { this.own(); this.save(); }",
    "}",
    "export class Borrowed {",
    "  save() {}",
    "  lend(this: Window) { this.save(); }",
    "}",
    "export class Around {",
    "  save() {}",
    "  make() { return class { save() {} go() { this.save(); } }; }",
    "  other() { class Inner { save() {} go() { this.save(); } } return Inner; }",
    "}",
    "export class Loop extends Loop2 {}",
    "class Loop2 extends Loop { spin() { this.nothing(); } }",
    "export class Clock extends Around {",
    "  constructor(private save: () => void, now: () => void) { super(); this.save(); }",
    "  tick() { this.save(); this.now(); this.make(); }",
    "}",
  ].join("\n"),
  "same.ts": [
    "export class S {",
    "  static make() { leafStatic(); }",
    "  make() { leafInst(); }",
    "  static bootStatic() { this.make(); }",
    "  bootInst() { this.make(); }",
    "  #open() { leafPriv(); }",
    "  open() { leafPub(); }",
    "  callPriv() { this.#open(); }",
    "  callPub() { this.open(); }",
    "}",
    "export function leafStatic() {}",
    "export function leafInst() {}",
    "export function leafPriv() {}",
    "export function leafPub() {}",
  ].join("\n"),
  "edge.ts": [
    "export class ParamHolder {",
    "  constructor(private cb: () => void) {}",
    "  tickOnce() { this.cb(); }",
    "}",
    "export class Vault {",
    "  #secret() {}",
    "  unlock() { this.#secret(); }",
    "  later() {",
    "    return () => {",
    "      this.#secret();",
    "    };",
    "  }",
    "}",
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
  root = realpathSync(mkdtempSync(join(tmpdir(), "codemap-this-calls-")));
  write(FILES);
  codemap("--full");
}, LIMIT_MS);

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("calls through this and super", () => {
  it("lead to the method of the class or of a base class", () => {
    expect(targets("base.ts")).toEqual([
      "7 this.flush > base.ts:4",
      "7 this.hook > base.ts:6",
      "15 this.flush > base.ts:10",
    ]);
    expect(targets("store.ts")).toEqual([
      "4 this.save > base.ts:15",
      "5 this.boot > base.ts:2",
      "6 this.save > ?",
      "7 this.run > ?",
      "7 this.load > store.ts:11",
      "8 this.save > ?",
      "10 super.flush > base.ts:10",
      "11 this.flush > store.ts:10",
      "12 super.make > base.ts:3",
      "12 this.of > store.ts:13",
      "12 this.run > ?",
      "15 this.of > store.ts:14",
      "15 this.make > ?",
      "15 this.missing > ?",
    ]);
  });

  it("lead nowhere when the class is not certain", () => {
    expect(targets("odd.ts")).toEqual([
      "4 this.open > odd.ts:3",
      "5 this.open > odd.ts:4",
      "8 this.own > odd.ts:8",
      "8 this.save > ?",
      "12 this.save > ?",
      "16 this.save > odd.ts:16",
      "17 this.save > odd.ts:17",
      "20 this.nothing > ?",
      "22 this.save > odd.ts:22",
      "23 this.save > odd.ts:22",
      "23 this.now > ?",
      "23 this.make > odd.ts:16",
    ]);
  });
});

describe("impact", () => {
  it("lists the methods that call it", () => {
    expect(callers("save", "base.ts")).toEqual(["run store.ts:3"]);
    expect(callers("boot", "base.ts")).toEqual(["run store.ts:3"]);
    expect(callers("load", "store.ts")).toEqual(["run store.ts:7"]);
  });

  it("gives a subclass that overrides the method its own calls", () => {
    expect(callers("flush", "store.ts")).toEqual(["load store.ts:11"]);
    expect(callers("flush", "base.ts")).toEqual([
      "flush store.ts:10",
      "save base.ts:15",
      "stop base.ts:7",
    ]);
  });

  it("goes on from method to method, in both directions", () => {
    expect(
      impact("leaf", "up", "--depth", "3").matches.map(
        (m) => `${m.depth} ${m.name} ${m.file_path.slice(4)}`,
      ),
    ).toEqual([
      "1 flush base.ts",
      "2 save base.ts",
      "2 stop base.ts",
      "2 flush store.ts",
      "3 load store.ts",
      "3 run store.ts",
    ]);
    expect(callees("load", "store.ts", 3)).toEqual([
      "1 calls flush",
      "2 calls flush",
      "3 calls leaf",
    ]);
  });
});

describe("two members with one name in a class", () => {
  const walk = (target: string, direction: string) =>
    impact(target, direction, "--depth", "3").matches.map(
      (m) => `${m.depth} ${m.name} ${m.line_start}`,
    );

  it("impact keeps static and instance members apart", () => {
    expect(walk("leafStatic", "up")).toEqual(["1 make 2", "2 bootStatic 4"]);
    expect(walk("leafInst", "up")).toEqual(["1 make 3", "2 bootInst 5"]);
    expect(walk("bootStatic", "down")).toEqual(["1 make 2", "2 leafStatic 11"]);
    expect(walk("bootInst", "down")).toEqual(["1 make 3", "2 leafInst 12"]);
  });

  it("impact keeps #open and open apart", () => {
    expect(walk("leafPriv", "up")).toEqual(["1 open 6", "2 callPriv 8"]);
    expect(walk("leafPub", "up")).toEqual(["1 open 7", "2 callPub 9"]);
    expect(walk("callPriv", "down")).toEqual(["1 open 6", "2 leafPriv 13"]);
    expect(walk("callPub", "down")).toEqual(["1 open 7", "2 leafPub 14"]);
  });
});

describe("a constructor parameter that declares a property", () => {
  it("trace finds the path to it", () => {
    const { path, snippets } = trace("tickOnce", "cb");
    expect(path).toMatchObject([
      { caller_name: "tickOnce", callee_name: "this.cb", line_start: 3 },
    ]);
    expect(snippets.map((s) => `${s.name} ${s.line_start}`)).toEqual([
      "tickOnce 3",
      "cb 2",
    ]);
  });

  it("impact names it with its line in both directions", () => {
    expect(impact("tickOnce", "down").matches).toMatchObject([
      { depth: 1, name: "cb", file_path: "src/edge.ts", line_start: 2 },
    ]);
    expect(callers("cb", "edge.ts")).toEqual(["tickOnce edge.ts:3"]);
  });
});

describe("trace, explore, node and find-symbol-references", () => {
  it("trace finds the path and shows the right source", () => {
    const { path, snippets } = trace("run", "leaf");
    expect(path.map((hop) => `${hop.caller_name} ${hop.callee_name}`)).toEqual([
      "run this.save",
      "save this.flush",
      "flush leaf",
    ]);
    expect(
      snippets.map((s) => `${s.name} ${s.file_path.slice(4)}:${s.line_start}`),
    ).toEqual([
      "run store.ts:3",
      "save base.ts:15",
      "flush base.ts:10",
      "leaf base.ts:17",
    ]);
    expect(trace("run", "save").path).toHaveLength(1);
  });

  it("an abstract method doesn't hide the only one with a body", () => {
    expect(callees("send", "sender.ts", 2)).toEqual([
      "1 calls transmit",
      "2 calls pulse",
    ]);
    expect(trace("send", "pulse").path).toHaveLength(2);
  });

  it("explore and node name callers and callees", () => {
    for (const command of ["explore", "node"] as const) {
      expect(neighbors(command, "boot")).toContain("called_by run");
      expect(neighbors(command, "load")).toContain("calls flush");
    }
  });

  it("find-symbol-references lists the calls", () => {
    expect(
      json<Record<string, unknown>[]>(
        "query",
        "--json",
        "--recipe",
        "find-symbol-references",
        "--params",
        "name=boot,file_path=src/base.ts",
      ),
    ).toMatchObject([
      {
        file_path: "src/store.ts",
        line_start: 5,
        column_start: 23,
        column_end: 27,
        kind: "member",
        is_write: 0,
        resolution_kind: "imported",
      },
    ]);
  });

  it("find-symbol-references lists the calls to a #private method", () => {
    expect(
      json<Record<string, unknown>[]>(
        "query",
        "--json",
        "--recipe",
        "find-symbol-references",
        "--params",
        "name=secret,file_path=src/edge.ts",
      ),
    ).toMatchObject([
      {
        line_start: 7,
        column_start: 18,
        column_end: 25,
        kind: "member",
        is_write: 0,
        resolution_kind: "same-file",
        scope_kind: "method",
        scope_owner: "unlock",
      },
      { line_start: 10, scope_kind: "method", scope_owner: "later" },
    ]);
  });
});

describe("an updated index", () => {
  it(
    "equals a rebuilt one after a class above changes",
    () => {
      write({
        "far.ts": [
          'import { Store } from "./store";',
          "export class Far extends Store { go() { this.boot(); this.save(1); super.stop(); } }",
        ].join("\n"),
      });
      const graph = () =>
        json(
          "query",
          "--json",
          `SELECT c.file_path, c.line_start, c.column_start, c.callee_name,
                  c.callee_resolution_kind, s.file_path AS target, s.line_start AS target_line
           FROM calls c LEFT JOIN symbols s ON s.id = c.callee_symbol_id
           ORDER BY 1, 2, 3, 4`,
        );
      const base = readFileSync(join(root, "src/base.ts"), "utf8");
      const barrel = readFileSync(join(root, "src/barrel.ts"), "utf8");
      const edits: Record<string, string>[] = [
        { "base.ts": `\n${base}` },
        { "base.ts": base.replace("  boot() {}\n", "") },
        { "base.ts": base.replace("Middle extends Root", "Middle") },
        { "base.ts": base, "barrel.ts": "export class Parent { save() {} }" },
        { "barrel.ts": "" },
        { "barrel.ts": barrel },
      ];
      for (const files of edits) {
        write(files);
        const updated = graph();
        codemap("--full");
        expect(updated).toEqual(graph());
      }
      expect(targets("far.ts")).toEqual([
        "2 this.boot > base.ts:2",
        "2 this.save > base.ts:15",
        "2 super.stop > base.ts:7",
      ]);
    },
    LIMIT_MS,
  );
});
