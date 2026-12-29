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

import type { ImpactResult } from "../application/impact-answer";
import type { CallPathHop } from "../application/trace-engine";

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

const query = <T>(sql: string): T[] =>
  JSON.parse(codemap("query", "--json", sql)) as T[];

const impact = (target: string, ...args: string[]) =>
  JSON.parse(codemap("impact", target, "--json", ...args)) as ImpactResult;

const matches = (target: string, direction: "up" | "down", ...args: string[]) =>
  impact(target, "--direction", direction, ...args).matches.map(
    (m) =>
      `${m.depth} ${m.edge} ${m.name} ${m.file_path}:${m.line_start ?? ""}`,
  );

const trace = (from: string, to: string) =>
  (
    JSON.parse(codemap("trace", "--from", from, "--to", to)) as {
      path: CallPathHop[];
    }
  ).path.map((hop) => `${hop.caller_name} ${hop.via} ${hop.callee_name}`);

const recipe = <T>(id: string, params: string) =>
  JSON.parse(
    codemap("query", "--json", "--recipe", id, "--params", params),
  ) as T[];

const FILES: Record<string, string> = {
  "package.json": "{}",
  "helper.ts": "export function helper(n?: unknown) { return n; }",
  "forms.ts": [
    'import { helper } from "./helper";',
    'const key = "k";',
    "export const o = {",
    "  shorthand() { helper(); },",
    "  classic: function () { helper(); },",
    "  arrow: () => { helper(); },",
    "  get read() { return helper(); },",
    "  set write(v: number) { helper(v); },",
    '  "Call[a.b]:exit"() { helper(); },',
    "  nested: { deep() { helper(); } },",
    "  callback() { [1].map(() => helper()); },",
    "  [key]() { helper(); },",
    "};",
    "export const wrapped = Object.freeze(() => helper());",
  ].join("\n"),
  "rule.ts": [
    'import { helper } from "./helper";',
    "export default {",
    "  create() {",
    "    return { Rule(n: number) { helper(n); } };",
    "  },",
    "};",
  ].join("\n"),
  "factory.ts": [
    'import { helper } from "./helper";',
    "export function makeStore() {",
    "  return { save() { helper(); } };",
    "}",
  ].join("\n"),
  "app.ts": [
    'import { makeStore } from "./factory";',
    "export function app() { return makeStore(); }",
  ].join("\n"),
  "publish.ts": [
    "function send() {}",
    "export function toTarget() {",
    "  return { publish() { send(); }, isOpen() { return true; } };",
    "}",
    "export function preview() { return toTarget().isOpen(); }",
    "export function announce() { toTarget(); report(); }",
    "function report() { send(); }",
    "export function makeAndCall() { report(); return { later() { send(); } }; }",
    "export function useBoth() { makeAndCall(); }",
  ].join("\n"),
  "drop.ts": [
    "function drop() {}",
    "class Base { load() {} }",
    "export class Leaf extends Base { load() { drop(); } }",
    "export function mixed(b: Base) { b.load(); return { kept() { drop(); } }; }",
    "export function usesMixed(b: Base) { mixed(b); }",
  ].join("\n"),
  "wire.ts": [
    "function wire() {}",
    "function inner() { wire(); }",
    "function middle() { inner(); }",
    "export function outer() { middle(); return { hold() { wire(); } }; }",
    "export function top() { outer(); }",
  ].join("\n"),
  "namesakes.ts": [
    "function red() {}",
    "function blue() {}",
    "function green() {}",
    "export function makeRed() { return { run() { red(); } }; }",
    "export function makeBlue() { return { run() { blue(); } }; }",
    "export function run() { green(); }",
    "export function useRun() { run(); }",
  ].join("\n"),
  "odd.ts": [
    'import { helper } from "./helper";',
    "const registry: Record<string, unknown> = {};",
    'export function make() { return { "$anon_1"() { helper(); } }; }',
    'export function blank() { return { ""() { helper(); } }; }',
    "registry",
    "  .late = () => { helper(); };",
    "export class Quoted {",
    '  "quoted" = (n: number) => { if (n) helper(); };',
    "  plain = (n: number) => { if (n) helper(); };",
    "}",
    "export const Expression = class { inner = () => { helper(); } };",
  ].join("\n"),
  "twins.ts": [
    "function west() {}",
    "function east() {}",
    "export function both() { return [{ go() { west(); } }, { go() { east(); } }]; }",
  ].join("\n"),
  "nested.ts": [
    "function deepLeft() {}",
    "function deepRight() {}",
    "export function left() { function step() { deepLeft(); } step(); }",
    "export function right() { function step() { deepRight(); } step(); }",
  ].join("\n"),
  "apply.ts": [
    "export function applyTo(create: () => void) { create(); }",
    "export function start(ring: () => void) { ring(); }",
  ].join("\n"),
  "import.ts": [
    'import { ring } from "@acme/bells";',
    "export function answer() { ring(); }",
  ].join("\n"),
  "bell.ts": [
    "function chime() {}",
    "export const bell = { ring() { chime(); } };",
  ].join("\n"),
  "gate.ts": [
    "function creak() {}",
    "export const gate = { swing() { creak(); } };",
  ].join("\n"),
  "door.ts": [
    'import { gate } from "./gate";',
    "export function visit() { gate.swing(); }",
  ].join("\n"),
  "fields.ts": [
    'import { helper } from "./helper";',
    "export class Panel {",
    "  onClick = () => { helper(); };",
    "}",
    "export function open() { return new Panel(); }",
  ].join("\n"),
  "decorated.ts": [
    "function bound(..._: unknown[]) {}",
    "function chirp() {}",
    "export class Bird {",
    "  @bound",
    "  sing = () => { chirp(); };",
    "}",
  ].join("\n"),
  "assigned.js": [
    'const { helper } = require("./helper");',
    "function Foo() {}",
    "exports.first = function () { helper(); };",
    "Foo.prototype.second = () => { helper(); };",
    "module.exports = function () { helper(); };",
  ].join("\n"),
};

function write(files: Record<string, string>) {
  mkdirSync(join(root, "src"), { recursive: true });
  for (const [path, text] of Object.entries(files)) {
    writeFileSync(
      join(root, path === "package.json" ? path : `src/${path}`),
      text,
    );
  }
}

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "object-methods-")));
  write(FILES);
  codemap("--full");
}, LIMIT_MS);

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const callersIn = (file: string) =>
  query<{ caller_name: string }>(
    `SELECT caller_name FROM calls WHERE file_path = 'src/${file}'
       AND callee_name = 'helper' AND provenance = 'ast'
     ORDER BY line_start, column_start`,
  ).map((row) => row.caller_name);

describe("the caller of a call in a function with a fixed member name", () => {
  it("is that name in an object literal, and the enclosing one without a name", () => {
    expect(callersIn("forms.ts")).toEqual([
      "shorthand",
      "classic",
      "arrow",
      "read",
      "write",
      "Call[a.b]:exit",
      "deep",
      "callback",
      "<module>",
      "<module>",
    ]);
  });

  it("is the class field that holds it", () => {
    expect(callersIn("fields.ts")).toEqual(["onClick"]);
  });

  it("is the member it is assigned to, but not `module.exports`", () => {
    expect(callersIn("assigned.js")).toEqual(["first", "second", "<module>"]);
  });
});

describe("impact", () => {
  it("goes from a decorated class field to its class", () => {
    expect(matches("chirp", "up")).toEqual([
      "1 called_by sing src/decorated.ts:4",
      "2 created_by Bird src/decorated.ts:3",
    ]);
    expect(
      query(
        `SELECT c.line_start, s.name FROM calls c JOIN symbols s ON s.id = c.callee_symbol_id
         WHERE c.provenance = 'creates' AND c.file_path = 'src/decorated.ts'`,
      ),
    ).toEqual([{ line_start: 5, name: "sing" }]);
  });

  it("doesn't take the function that creates an object for a caller", () => {
    expect(matches("send", "up", "--depth", "0")).toEqual([
      "1 called_by publish src/publish.ts:3",
      "1 called_by report src/publish.ts:7",
      "1 called_by later src/publish.ts:8",
      "2 called_by announce src/publish.ts:6",
      "2 called_by makeAndCall src/publish.ts:8",
      "2 created_by toTarget src/publish.ts:2",
      "3 called_by useBoth src/publish.ts:9",
    ]);
  });

  it("keeps a caller that also creates an object, at the depth of the call", () => {
    expect(matches("wire", "up", "--depth", "0")).toEqual([
      "1 called_by inner src/wire.ts:2",
      "1 called_by hold src/wire.ts:4",
      "2 called_by middle src/wire.ts:3",
      "3 called_by outer src/wire.ts:4",
      "4 called_by top src/wire.ts:5",
    ]);
  });

  it("goes on for a creator that calls through a base class", () => {
    expect(matches("drop", "up")).toEqual([
      "1 called_by load src/drop.ts:3",
      "1 called_by kept src/drop.ts:4",
      "2 called_via_base mixed src/drop.ts:4",
      "3 called_by usesMixed src/drop.ts:5",
    ]);
  });

  it("names the method and the function that creates it", () => {
    const up = matches("helper", "up");
    expect(up).toContain("1 called_by Rule src/rule.ts:4");
    expect(up).toContain("2 created_by create src/rule.ts:3");
    expect(up).toContain("1 called_by save src/factory.ts:3");
    expect(up).toContain("2 created_by makeStore src/factory.ts:2");
    expect(up).toContain("1 called_by onClick src/fields.ts:3");
    expect(up).toContain("2 created_by Panel src/fields.ts:2");
    expect(up).toContain("1 called_by Call[a.b]:exit src/forms.ts:9");
  });

  it("lists the methods that a function creates, and not what they call", () => {
    expect(matches("makeStore", "down")).toEqual([
      "1 creates save src/factory.ts:3",
    ]);
  });

  it("starts at a method", () => {
    expect(matches("save", "up")).toEqual([
      "1 created_by makeStore src/factory.ts:2",
    ]);
    expect(matches("save", "down")).toEqual(["1 calls helper src/factory.ts:"]);
  });

  it("keeps two methods and a function with one name in one file apart", () => {
    expect(matches("red", "up")).toEqual([
      "1 called_by run src/namesakes.ts:4",
      "2 created_by makeRed src/namesakes.ts:4",
    ]);
    expect(matches("blue", "up")).toEqual([
      "1 called_by run src/namesakes.ts:5",
      "2 created_by makeBlue src/namesakes.ts:5",
    ]);
    expect(matches("green", "up")).toEqual([
      "1 called_by run src/namesakes.ts:6",
      "2 called_by useRun src/namesakes.ts:7",
    ]);
  });

  it("doesn't take a parameter or an import for a method with that name", () => {
    expect(matches("applyTo", "down")).toEqual([
      "1 calls create src/apply.ts:",
    ]);
    expect(matches("chime", "up")).toEqual(["1 called_by ring src/bell.ts:2"]);
    expect(trace("start", "chime")).toEqual([]);
    expect(trace("answer", "chime")).toEqual([]);
  });

  it("follows a method whose name looks like an unnamed block", () => {
    const up = matches("helper", "up");
    expect(up).toContain("1 called_by $anon_1 src/odd.ts:3");
    expect(up).toContain("2 created_by make src/odd.ts:3");
  });

  it("leaves a method with an empty name to the function around it", () => {
    expect(matches("helper", "up")).toContain("1 called_by blank src/odd.ts:4");
  });

  it("lists two methods with one name in one file downwards, too", () => {
    write({
      "twins.ts": FILES["twins.ts"]!.replace("}, { go", "},\n  { go"),
    });
    codemap("--full");
    expect(matches("both", "down")).toEqual([
      "1 creates go src/twins.ts:3",
      "1 creates go src/twins.ts:4",
    ]);
    const cut = impact("both", "--direction", "down", "--limit", "1").summary;
    expect(cut).toMatchObject({ nodes: 2, terminated_by: "exhausted" });
    const all = impact("both", "--direction", "down", "--limit", "2").summary;
    expect(all).toMatchObject({ nodes: 2, terminated_by: "exhausted" });
    write({ "twins.ts": FILES["twins.ts"]! });
    codemap("--full");
  });

  it("tells two of them on one line apart", () => {
    expect(matches("west", "up")).toEqual([
      "1 called_by go src/twins.ts:3",
      "2 created_by both src/twins.ts:3",
    ]);
  });

  it("counts the caller behind a method that --limit leaves out", () => {
    const cut = impact("red", "--direction", "up", "--limit", "1");
    expect(cut.matches.map((m) => m.name)).toEqual(["run"]);
    expect(cut.summary).toMatchObject({ nodes: 2, terminated_by: "exhausted" });
  });
});

describe("the other answers about a method", () => {
  it("trace starts at it and passes through it", () => {
    expect(trace("Rule", "helper")).toEqual(["Rule calls helper"]);
    expect(trace("app", "helper")).toEqual([
      "app calls makeStore",
      "makeStore creates save",
      "save calls helper",
    ]);
  });

  it("trace names impact for a call of a function in an object, and only then", () => {
    const note = (from: string, to: string) =>
      (
        JSON.parse(codemap("trace", "--from", from, "--to", to)) as {
          note: string;
        }
      ).note;
    expect(trace("visit", "swing")).toEqual([]);
    expect(note("visit", "swing")).toBe(
      "`visit` reaches `swing` through a call of a function in an object, which trace doesn't follow. impact for `swing` with direction up does.",
    );
    expect(note("visit", "creak")).toBe(
      "`visit` reaches `creak` through a call of a function in an object, which trace doesn't follow. impact for `creak` with direction up does.",
    );
    expect(note("answer", "swing")).toStartWith(
      "Codemap found no path from `answer` to `swing`",
    );
  });

  it("explore lists the caller of a function in an object", () => {
    const { rows } = JSON.parse(codemap("explore", "swing")) as {
      rows: { name?: string; edge: string; file_path: string }[];
    };
    expect(rows.map(({ edge, name }) => `${edge} ${name}`)).toContain(
      "called_by visit",
    );
  });

  it("trace tells functions with one name in one file apart", () => {
    expect(trace("makeRed", "red")).toEqual([
      "makeRed creates run",
      "run calls red",
    ]);
    expect(trace("makeRed", "blue")).toEqual([]);
    expect(trace("makeRed", "green")).toEqual([]);
    expect(trace("useRun", "red")).toEqual([]);
    expect(trace("useRun", "green")).toEqual([
      "useRun calls run",
      "run calls green",
    ]);
    expect(trace("left", "deepLeft")).toEqual([
      "left calls step",
      "step calls deepLeft",
    ]);
    expect(trace("left", "deepRight")).toEqual([]);
    expect(trace("run", "blue")).toEqual(["run calls blue"]);
  });

  it("trace shows the source of the one on the path", () => {
    const sources = (to: string) =>
      (
        JSON.parse(codemap("trace", "--from", "both", "--to", to)) as {
          snippets: { name: string; source: string }[];
        }
      ).snippets.map((snippet) => snippet.name);
    expect(sources("east")).toEqual(["both", "go", "east"]);
    const lines = (from: string, to: string) => {
      const { snippets } = JSON.parse(
        codemap("trace", "--from", from, "--to", to),
      ) as { snippets: { name: string; line_start: number }[] };
      return snippets.map((s) => `${s.name}:${s.line_start}`);
    };
    expect(lines("makeBlue", "blue")).toEqual([
      "makeBlue:5",
      "run:5",
      "blue:2",
    ]);
    expect(lines("run", "blue")).toEqual(["run:5", "blue:2"]);
  });

  it("show points at the name, also on a later line", () => {
    expect(JSON.parse(codemap("show", "late", "--json")).matches).toMatchObject(
      [{ line_start: 6, name_column_start: 3, name_column_end: 7 }],
    );
  });

  it("a class field that holds a function is a method, with quotes and without", () => {
    expect(
      query(
        `SELECT name, kind, complexity, signature, parent_name FROM symbols
         WHERE file_path = 'src/odd.ts' AND name IN ('quoted', 'plain', 'inner') ORDER BY line_start`,
      ),
    ).toEqual([
      {
        name: "quoted",
        kind: "method",
        complexity: 2,
        signature: "quoted(n)",
        parent_name: "Quoted",
      },
      {
        name: "plain",
        kind: "method",
        complexity: 2,
        signature: "plain(n)",
        parent_name: "Quoted",
      },
      {
        name: "inner",
        kind: "method",
        complexity: 1,
        signature: "inner()",
        parent_name: "Expression",
      },
    ]);
  });

  it("show finds it with the function that creates it", () => {
    const { matches: found } = JSON.parse(codemap("show", "Rule", "--json"));
    expect(found).toMatchObject([
      {
        kind: "method",
        file_path: "src/rule.ts",
        line_start: 4,
        signature: "Rule(n)",
        parent_name: "create",
      },
    ]);
  });

  it("explore lists it as a caller, and the function that creates it", () => {
    const edges = (name: string) =>
      (
        JSON.parse(codemap("explore", name)) as {
          rows: { name?: string; edge: string; kind?: string }[];
        }
      ).rows
        .filter((row) => row.kind !== "file")
        .map((row) => `${row.edge} ${row.name}`);
    expect(edges("helper")).toContain("called_by save");
    expect(edges("save")).toEqual(["created_by makeStore", "calls helper"]);
  });

  it("a name lookup never takes it for a variable or a top-level symbol", () => {
    expect(
      query(
        "SELECT name FROM symbols WHERE file_path = 'src/forms.ts' AND scope_local_id = 0 ORDER BY line_start",
      ),
    ).toEqual([{ name: "key" }, { name: "o" }, { name: "wrapped" }]);
    expect(
      query(
        "SELECT 1 FROM bindings b JOIN symbols s ON s.id = b.resolved_symbol_id WHERE s.kind IN ('method', 'getter', 'setter')",
      ),
    ).toEqual([]);
  });

  it("creating a method is not a call", () => {
    const sites = recipe("find-call-sites", "callee=save");
    expect(sites).toEqual([]);
  });
});

describe("an updated index", () => {
  it(
    "equals a rebuilt one after methods move, change and go away",
    () => {
      const graph = () => [
        query(
          `SELECT c.file_path, c.caller_name, c.caller_scope, c.callee_name, c.line_start,
                  c.provenance, c.callee_resolution_kind, s.file_path AS callee_file, s.line_start AS callee_line
           FROM calls c LEFT JOIN symbols s ON s.id = c.callee_symbol_id
           ORDER BY 1, 5, c.column_start, 4, 6`,
        ),
        query(
          "SELECT file_path, name, kind, line_start, parent_name, scope_local_id FROM symbols ORDER BY 1, 4, name_column_start, 2",
        ),
      ];
      const original = readFileSync(join(root, "src/factory.ts"), "utf8");
      for (const text of [
        `\n${original}`,
        original.replace("save()", "store()"),
        original.replace("{ save() { helper(); } }", "helper()"),
        original,
      ]) {
        write({ "factory.ts": text });
        const updated = graph();
        codemap("--full");
        expect(updated).toEqual(graph());
      }
    },
    LIMIT_MS,
  );
});
