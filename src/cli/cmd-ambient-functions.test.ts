import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { fixtureGitEnv } from "../test-helpers/git-env";

const indexTs = join(import.meta.dir, "..", "index.ts");

let root: string;

function run(command: string[]): string {
  const proc = Bun.spawnSync(command, {
    cwd: root,
    env: { ...fixtureGitEnv(), CODEMAP_ROOT: root },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(`${command.join(" ")}: ${proc.stderr.toString()}`);
  }
  return proc.stdout.toString();
}

const codemap = (...args: string[]) =>
  run([process.execPath, indexTs, ...args]);

function write(files: Record<string, string>): void {
  for (const [name, source] of Object.entries(files)) {
    writeFileSync(join(root, "src", name), source);
  }
}

function query(sql: string): unknown[][] {
  using db = new Database(join(root, ".codemap", "index.db"), {
    readonly: true,
  });
  return db.query(sql).values();
}

const functionRows = () =>
  query(`SELECT name, line_start, is_exported, is_default_export
         FROM symbols WHERE kind = 'function' ORDER BY file_path, line_start`);

const callTargets = () =>
  query(`SELECT c.callee_name, s.kind, s.file_path, s.line_start
         FROM calls c LEFT JOIN symbols s ON s.id = c.callee_symbol_id
         ORDER BY c.file_path, c.line_start, c.column_start`);

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "codemap-ambient-")));
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "package.json"), "{}\n");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("module-level declare function", () => {
  it("records the symbol, its parameters, scope and export flags", () => {
    write({
      "lib.d.ts": `declare function local(): void;
/** Reads one. */
export declare function read<T>(key: string, fallback?: T): T;
export default function main(flag: boolean): void;
`,
    });
    codemap("--full");

    expect(functionRows()).toEqual([
      ["local", 1, 0, 0],
      ["read", 3, 1, 0],
      ["main", 4, 1, 1],
    ]);
    expect(
      query(`SELECT signature, doc_comment, return_type, param_count,
                    scope_local_id, body_line_count, complexity
             FROM symbols WHERE name = 'read'`),
    ).toEqual([
      ["read<T>(key, fallback): T", "Reads one.", "T", 2, 0, null, null],
    ]);
    expect(
      query(`SELECT owner_name, position, name, type_text, is_optional
             FROM function_params ORDER BY line_start, position`),
    ).toEqual([
      ["read", 0, "key", "string", 0],
      ["read", 1, "fallback", "T", 1],
      ["main", 0, "flag", "boolean", 0],
    ]);
    expect(
      query(`SELECT owner_symbol_name, kind, parent_local_id FROM scopes
             WHERE local_id > 0 ORDER BY local_id`),
    ).toEqual([
      ["local", "function", 0],
      ["read", "function", 0],
      ["main", "function", 0],
    ]);
    expect(JSON.parse(codemap("show", "read", "--json")).matches).toHaveLength(
      1,
    );
  });

  it("keeps one row per overload set and leaves nested signatures out", () => {
    write({
      "a.ts": `declare function ambient(a: string): void;
declare function ambient(a: number): void;
export function real(a: string): void;
export function real(a: number): void;
export function real(a: unknown): void {}
export function outer() {
  function inner(): void;
  function inner(a?: string) {}
}
{
  function block(): void;
  function block(a?: string) {}
}
`,
    });
    codemap("--full");

    expect(functionRows()).toEqual([
      ["ambient", 1, 0, 0],
      ["real", 5, 1, 0],
      ["outer", 6, 1, 0],
      ["inner", 8, 0, 0],
      ["block", 12, 0, 0],
    ]);
  });

  it("binds calls in the same file and through an import", () => {
    write({
      "lib.d.ts": "export declare function exp(b: number): string;\n",
      "use.ts": `import { exp } from "./lib.d.ts";
declare function top(a: string): void;
top("x");
exp(1);
`,
    });
    codemap("--full");

    expect(callTargets()).toEqual([
      ["top", "function", "src/use.ts", 2],
      ["exp", "function", "src/lib.d.ts", 1],
    ]);
    expect(
      query(`SELECT r.name, s.file_path, s.line_start FROM "references" r
             JOIN bindings b ON b.reference_id = r.id
             JOIN symbols s ON s.id = b.resolved_symbol_id
             WHERE r.file_path = 'src/use.ts' AND r.line_start > 2
             ORDER BY r.line_start`),
    ).toEqual([
      ["top", "src/use.ts", 2],
      ["exp", "src/lib.d.ts", 1],
    ]);
  });

  it("keeps merged namespaces and types reachable", () => {
    write({
      "lib.d.ts": `export declare function api(): void;
export declare namespace api { function json(): void }
export declare function Shape(): Shape;
export interface Shape { a: number }
`,
      "local.ts": `declare namespace local { function member(): void }
declare function local(): void;
local.member();
local();
`,
      "use.ts": `import { api, Shape } from "./lib.d.ts";
api();
api.json();
export let shape: Shape;
`,
    });
    codemap("--full");

    expect(callTargets()).toEqual([
      ["local.member", "function", "src/local.ts", 1],
      ["local", "function", "src/local.ts", 2],
      ["api", "function", "src/lib.d.ts", 1],
      ["api.json", "function", "src/lib.d.ts", 2],
    ]);
    expect(
      query(`SELECT r.file_path, s.kind FROM "references" r
             JOIN bindings b ON b.reference_id = r.id
             JOIN symbols s ON s.id = b.resolved_symbol_id
             WHERE r.name = 'Shape' AND r.kind = 'type' ORDER BY r.file_path`),
    ).toEqual([
      ["src/lib.d.ts", "interface"],
      ["src/use.ts", "interface"],
    ]);
  });

  for (const type of [
    "interface Shape { a: number }",
    "type Shape = { a: number };",
  ]) {
    const kind = type.split(" ")[0]!;
    const signature = "function Shape(): void;";
    for (const [order, lines] of [
      ["function first", [signature, type]],
      [`${kind} first`, [type, signature]],
    ] as const) {
      it(`separates a function from a merged ${kind}, ${order}`, () => {
        const uses = `Shape();
export const value = Shape;
export let typed: Shape;
`;
        write({
          "lib.d.ts": lines.map((line) => `export declare ${line}\n`).join(""),
          "local.ts": lines.map((line) => `declare ${line}\n`).join("") + uses,
          "use.ts": `import { Shape } from "./lib.d.ts";\n\n${uses}`,
        });
        codemap("--full");

        expect(
          callTargets().map(([callee, target]) => [callee, target]),
        ).toEqual([
          ["Shape", "function"],
          ["Shape", "function"],
        ]);
        expect(
          query(`SELECT r.file_path, r.line_start, s.kind FROM "references" r
                 JOIN bindings b ON b.reference_id = r.id
                 JOIN symbols s ON s.id = b.resolved_symbol_id
                 WHERE r.name = 'Shape' AND r.line_start > 2
                 ORDER BY r.file_path, r.line_start`),
        ).toEqual(
          ["src/local.ts", "src/use.ts"].flatMap((file) => [
            [file, 3, "function"],
            [file, 4, "function"],
            [file, 5, kind],
          ]),
        );
      });
    }
  }

  it("keeps a declare global function apart from a file-local namespace", () => {
    write({
      "a.ts": `export {};
declare global { function f(): void }
namespace f { export function m() {} }
f.m();
`,
    });
    codemap("--full");

    expect(callTargets()).toEqual([["f.m", null, null, null]]);
    expect(
      query("SELECT signature FROM symbols WHERE name = 'f' ORDER BY id"),
    ).toEqual([["global f(): void"], ["namespace f"]]);
  });

  it("stays out of recipes about dead, untested and risky code", () => {
    write({
      "ambient.d.ts": `// TODO: drop
/** @deprecated */
export declare function ambient(): void;
`,
      "real.ts": `// TODO: drop
/** @deprecated */
export function real() {}
`,
    });
    mkdirSync(join(root, ".codemap"));
    writeFileSync(join(root, ".codemap", "config.json"), '{"fts5":true}\n');
    const uncovered = (file: string) => ({
      path: file,
      statementMap: {
        "0": { start: { line: 3, column: 0 }, end: { line: 3, column: 1 } },
      },
      s: { "0": 0 },
    });
    writeFileSync(
      join(root, "coverage.json"),
      JSON.stringify({
        "src/ambient.d.ts": uncovered("src/ambient.d.ts"),
        "src/real.ts": uncovered("src/real.ts"),
      }),
    );
    codemap("--full");
    codemap("ingest-coverage", "coverage.json");

    for (const recipe of [
      "untested-and-dead",
      "coverage-confirmed-dead",
      "worst-covered-exports",
      "text-in-deprecated-functions",
      "refactor-risk-ranking",
    ]) {
      const rows = JSON.parse(
        codemap("query", "--json", "--recipe", recipe),
      ) as { file_path: string }[];
      expect({ recipe, files: rows.map((row) => row.file_path) }).toEqual({
        recipe,
        files: ["src/real.ts"],
      });
    }
  });

  it("gives the same rows after an incremental index as after a full one", () => {
    const use = `import { exp } from "./lib.d.ts";
exp(1);
`;
    write({
      "lib.d.ts": "export declare const other: string;\n",
      "use.ts": use,
    });
    run(["git", "init", "-q"]);
    run(["git", "add", "."]);
    run([
      "git",
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      "commit",
      "-qm",
      "init",
    ]);
    codemap("--full");
    write({
      "lib.d.ts": `export declare const other: string;
export declare function exp(b: number): string;
export declare function exp(b: string): string;
`,
    });
    codemap();
    const snapshot = () => [
      functionRows(),
      callTargets(),
      query(`SELECT r.file_path, r.name, r.line_start, r.column_start,
                    b.resolution_kind, s.name, s.line_start
             FROM "references" r JOIN bindings b ON b.reference_id = r.id
             LEFT JOIN symbols s ON s.id = b.resolved_symbol_id
             ORDER BY 1, 3, 4`),
    ];
    const incremental = snapshot();
    codemap("--full");

    expect(incremental[1]).toEqual([["exp", "function", "src/lib.d.ts", 2]]);
    expect(incremental).toEqual(snapshot());
  });
});
