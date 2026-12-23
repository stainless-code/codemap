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
  "namesakes.ts": [
    "function red() {}",
    "function blue() {}",
    "function green() {}",
    "export function makeRed() { return { run() { red(); } }; }",
    "export function makeBlue() { return { run() { blue(); } }; }",
    "export function run() { green(); }",
    "export function useRun() { run(); }",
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
  "fields.ts": [
    'import { helper } from "./helper";',
    "export class Panel {",
    "  onClick = () => { helper(); };",
    "}",
    "export function open() { return new Panel(); }",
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
  it("names the method and goes on to the function that creates it", () => {
    const up = matches("helper", "up");
    expect(up).toContain("1 called_by Rule src/rule.ts:4");
    expect(up).toContain("2 created_by create src/rule.ts:3");
    expect(up).toContain("1 called_by save src/factory.ts:3");
    expect(up).toContain("2 created_by makeStore src/factory.ts:2");
    expect(up).toContain("3 called_by app src/app.ts:2");
    expect(up).toContain("1 called_by onClick src/fields.ts:3");
    expect(up).toContain("2 created_by Panel src/fields.ts:2");
    expect(up).toContain("3 called_by open src/fields.ts:5");
    expect(up).toContain("1 called_by Call[a.b]:exit src/forms.ts:9");
  });

  it("goes down through the methods that a function creates", () => {
    expect(matches("makeStore", "down")).toEqual([
      "1 creates save src/factory.ts:",
      "2 calls helper src/factory.ts:",
    ]);
  });

  it("starts at a method", () => {
    expect(matches("save", "up")).toEqual([
      "1 created_by makeStore src/factory.ts:2",
      "2 called_by app src/app.ts:2",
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

  it("says so when --limit cuts the walk at a method", () => {
    const cut = impact("red", "--direction", "up", "--limit", "1");
    expect(cut.matches.map((m) => m.name)).toEqual(["run"]);
    expect(cut.summary.terminated_by).toBe("limit");
    expect(
      impact("red", "--direction", "up", "--limit", "2").summary.terminated_by,
    ).toBe("exhausted");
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

  it("symbol-neighborhood lists it as a caller, and its creator as indirect", () => {
    const edges = (params: string) =>
      recipe<{ name: string; edge: string; via: string }>(
        "symbol-neighborhood",
        params,
      )
        .filter((row) => row.via === "calls")
        .map((row) => `${row.edge} ${row.name}`);
    expect(edges("name=helper")).toContain("caller save");
    expect([...new Set(edges("name=save"))].toSorted()).toEqual([
      "callee helper",
      "indirect makeStore",
    ]);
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
