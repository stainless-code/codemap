import { Database } from "bun:sqlite";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { SymbolMatch } from "../application/show-engine";
import { buildShowResult } from "../application/show-engine";
import { SCHEMA_VERSION } from "../db";
import { parseShowRest } from "./cmd-show";

const repoRoot = join(import.meta.dir, "..", "..");
const indexTs = join(repoRoot, "src", "index.ts");
let bunBin: string | null = null;

async function runCli(
  args: readonly string[],
  envOverride: Record<string, string> = {},
): Promise<{ exitCode: number; out: string; err: string }> {
  if (bunBin === null) {
    throw new Error("cmd-show.test: bunBin not initialised by beforeAll.");
  }
  const proc = Bun.spawn([bunBin, indexTs, ...args], {
    cwd: repoRoot,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...envOverride },
  });
  const exitCode = await proc.exited;
  const out = await new Response(proc.stdout).text();
  const err = await new Response(proc.stderr).text();
  return { exitCode, out, err };
}

let projectRoot: string;

beforeAll(() => {
  bunBin = Bun.which("bun");
  if (!bunBin || !existsSync(indexTs)) {
    throw new Error(
      `cmd-show.test: cannot locate Bun (${bunBin}) or src entry (${indexTs}).`,
    );
  }
});

beforeEach(async () => {
  projectRoot = mkdtempSync(join(tmpdir(), "codemap-cli-show-"));
  mkdirSync(join(projectRoot, "src"), { recursive: true });
  writeFileSync(
    join(projectRoot, "src", "entry.ts"),
    "export function entryFn(): void {}\n",
    "utf8",
  );
  writeFileSync(join(projectRoot, "package.json"), "{}\n", "utf8");
  const idx = await runCli(["--full"], { CODEMAP_ROOT: projectRoot });
  expect(idx.exitCode).toBe(0);
});

afterEach(() => {
  rmSync(projectRoot, { recursive: true, force: true });
});

describe("parseShowRest", () => {
  it("returns help on --help / -h", () => {
    expect(parseShowRest(["show", "--help"]).kind).toBe("help");
    expect(parseShowRest(["show", "-h"]).kind).toBe("help");
  });

  it("errors when no <name> given", () => {
    const r = parseShowRest(["show"]);
    expect(r.kind).toBe("error");
    if (r.kind === "error") expect(r.message).toContain("missing <name>");
  });

  it("errors on extra positional argument (no fuzzy fallback)", () => {
    const r = parseShowRest(["show", "foo", "bar"]);
    expect(r.kind).toBe("error");
    if (r.kind === "error") expect(r.message).toContain("unexpected extra");
  });

  it("errors on unknown flag", () => {
    const r = parseShowRest(["show", "foo", "--regex"]);
    expect(r.kind).toBe("error");
    if (r.kind === "error") expect(r.message).toContain("--regex");
  });

  it("errors when --kind has no value", () => {
    const r = parseShowRest(["show", "foo", "--kind"]);
    expect(r.kind).toBe("error");
    if (r.kind === "error") expect(r.message).toContain("--kind");
  });

  it("errors when --in has no value", () => {
    const r = parseShowRest(["show", "foo", "--in"]);
    expect(r.kind).toBe("error");
    if (r.kind === "error") expect(r.message).toContain("--in");
  });

  it("parses bare name", () => {
    const r = parseShowRest(["show", "foo"]);
    expect(r).toEqual({
      kind: "run",
      name: "foo",
      kindFilter: undefined,
      inPath: undefined,
      query: undefined,
      withFts: false,
      printSql: false,
      json: false,
    });
  });

  it("parses --query field search", () => {
    const r = parseShowRest([
      "show",
      "--query",
      "kind:function name:Auth",
      "--json",
    ]);
    expect(r).toEqual({
      kind: "run",
      name: undefined,
      kindFilter: undefined,
      inPath: undefined,
      query: "kind:function name:Auth",
      withFts: false,
      printSql: false,
      json: true,
    });
  });

  it("errors when name and --query are both passed", () => {
    const r = parseShowRest(["show", "foo", "--query", "name:foo"]);
    expect(r.kind).toBe("error");
  });

  it("errors when --print-sql lacks --query", () => {
    const r = parseShowRest(["show", "foo", "--print-sql"]);
    expect(r.kind).toBe("error");
    if (r.kind === "error") expect(r.message).toContain("--print-sql");
  });

  it("errors when --kind used with --query", () => {
    const r = parseShowRest([
      "show",
      "--query",
      "name:foo",
      "--kind",
      "function",
    ]);
    expect(r.kind).toBe("error");
  });

  it("parses name + flags in any order", () => {
    const r = parseShowRest([
      "show",
      "--json",
      "--kind",
      "function",
      "foo",
      "--in",
      "src/cli",
    ]);
    expect(r).toEqual({
      kind: "run",
      name: "foo",
      kindFilter: "function",
      inPath: "src/cli",
      query: undefined,
      withFts: false,
      printSql: false,
      json: true,
    });
  });

  it("throws if rest[0] is not 'show'", () => {
    expect(() => parseShowRest(["query"])).toThrow();
  });
});

describe("buildShowResult — disambiguation envelope (Q-2)", () => {
  function match(
    file: string,
    name: string,
    kind = "function",
    line = 1,
  ): SymbolMatch {
    return {
      name,
      kind,
      file_path: file,
      line_start: line,
      line_end: line,
      signature: `${kind} ${name}`,
      is_exported: 1,
      parent_name: null,
      visibility: null,
    };
  }

  it("single match → no disambiguation block", () => {
    const r = buildShowResult([match("src/a.ts", "foo")]);
    expect(r.matches).toHaveLength(1);
    expect(r.disambiguation).toBeUndefined();
  });

  it("zero matches → empty matches, no disambiguation", () => {
    const r = buildShowResult([]);
    expect(r).toEqual({ matches: [] });
  });

  it("zero-match query JSON envelope preserves warning", () => {
    const r = buildShowResult([]);
    r.warning =
      "FTS requested (fts5 config or with_fts / --with-fts) but source_fts is empty. Re-index with --with-fts or fts5: true.";
    expect(r).toEqual({
      matches: [],
      warning: r.warning,
    });
  });

  it("multi-match adds disambiguation with n + by_kind + files + hint", () => {
    const r = buildShowResult([
      match("src/a.ts", "foo", "function"),
      match("src/b.ts", "foo", "function"),
      match("src/c.ts", "foo", "const"),
    ]);
    expect(r.matches).toHaveLength(3);
    expect(r.disambiguation).toEqual({
      n: 3,
      by_kind: { function: 2, const: 1 },
      files: ["src/a.ts", "src/b.ts", "src/c.ts"],
      hint: "Multiple matches. Narrow with --kind <kind>, --in <path>, or --query 'kind:… name:… path:…'.",
    });
  });

  it("dedupes files in disambiguation.files", () => {
    const r = buildShowResult([
      match("src/a.ts", "foo", "function", 5),
      match("src/a.ts", "foo", "function", 50),
    ]);
    expect(r.disambiguation?.files).toEqual(["src/a.ts"]);
  });
});

describe("runShowCmd — query zero-match JSON envelope", () => {
  it("returns {matches:[]} with exit 0 for --query --json", async () => {
    const r = await runCli(
      ["show", "--query", "name:DefinitelyNotIndexed", "--json"],
      { CODEMAP_ROOT: projectRoot },
    );
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.out)).toEqual({ matches: [] });
  });

  it("returns warning when --with-fts and source_fts empty", async () => {
    const r = await runCli(
      ["show", "--query", "secretToken", "--with-fts", "--json"],
      { CODEMAP_ROOT: projectRoot },
    );
    expect(r.exitCode).toBe(0);
    const json = JSON.parse(r.out) as { matches: unknown[]; warning?: string };
    expect(json.matches).toEqual([]);
    expect(json.warning).toContain("source_fts is empty");
    expect(r.err).toContain("source_fts is empty");
  });

  it("prints generated SQL for --query --print-sql", async () => {
    const r = await runCli(
      ["show", "--query", "kind:function name:entry", "--print-sql"],
      { CODEMAP_ROOT: projectRoot },
    );
    expect(r.exitCode).toBe(0);
    expect(r.out).toContain("kind = 'function'");
    expect(r.out).toContain("name LIKE '%entry%'");
    expect(r.out).toContain("ORDER BY file_path ASC, line_start ASC");
  });
});

describe("TypeScript namespaces", () => {
  async function indexNamespace(source: string) {
    writeFileSync(join(projectRoot, "src", "namespace.ts"), source);
    const indexed = await runCli(["--full"], { CODEMAP_ROOT: projectRoot });
    expect(indexed.exitCode).toBe(0);
    return new Database(join(projectRoot, ".codemap/index.db"), {
      readonly: true,
    });
  }

  it("resolves enclosing ambient declarations inside global augmentations", async () => {
    using db = await indexNamespace(`
declare module "x" {
  interface Local {}
  global {
    interface G extends Local {}
    const ambient: Local;
  }
}
`);
    expect(
      db
        .query(`
      SELECT b.resolution_kind, s.parent_name FROM "references" r
      JOIN bindings b ON b.reference_id = r.id
      LEFT JOIN symbols s ON s.id = b.resolved_symbol_id
      WHERE r.name = 'Local'
      ORDER BY r.line_start
    `)
        .values(),
    ).toEqual([
      ["same-file", "x"],
      ["same-file", "x"],
    ]);
  });

  it("binds heritage and type queries across merged namespaces", async () => {
    using db = await indexNamespace(`
namespace N { export interface Base {} export const foo = { bar: 1 }; }
namespace N {
  export interface Derived extends Base {}
  export class Child implements Base {}
  export type Bar = typeof foo.bar;
}
`);
    expect(
      db
        .query(`
      SELECT r.name, s.kind FROM "references" r
      JOIN bindings b ON b.reference_id = r.id
      LEFT JOIN symbols s ON s.id = b.resolved_symbol_id
      WHERE r.is_write = 0 AND r.name IN ('Base', 'foo')
      ORDER BY r.line_start
    `)
        .values(),
    ).toEqual([
      ["Base", "interface"],
      ["Base", "interface"],
      ["foo", "const"],
    ]);
  });

  it("binds merged namespace homonyms in the reference's lookup space", async () => {
    using db = await indexNamespace(`
namespace N { export interface Base {} export interface foo {} }
namespace N { export const Base = 1; export const foo = { bar: 1 }; }
namespace N {
  export interface Derived extends Base {}
  export type Bar = typeof foo.bar;
  export type MissingType = OnlyValue;
  export const missingValue = OnlyType;
}
namespace N { export const OnlyValue = 1; export interface OnlyType {} }
`);
    expect(
      db
        .query(`
      SELECT r.name, r.kind, s.kind FROM "references" r
      JOIN bindings b ON b.reference_id = r.id
      LEFT JOIN symbols s ON s.id = b.resolved_symbol_id
      WHERE r.is_write = 0 AND r.name IN ('Base', 'foo', 'OnlyValue', 'OnlyType')
      ORDER BY r.line_start
    `)
        .values(),
    ).toEqual([
      ["Base", "type", "interface"],
      ["foo", "value", "const"],
      ["OnlyValue", "type", null],
      ["OnlyType", "value", null],
    ]);
  });

  it("keeps same-block value and type merges in their own lookup space", async () => {
    using db = await indexNamespace(
      "namespace N { export interface run {} export function run() {} export function go() { run(); } export type Alias = run; }",
    );
    expect(
      db
        .query(`
      SELECT c.callee_name, s.kind FROM calls c
      LEFT JOIN symbols s ON s.id = c.callee_symbol_id
      WHERE c.callee_name = 'run'
    `)
        .values(),
    ).toEqual([["run", "function"]]);
    expect(
      db
        .query(`
      SELECT r.kind, s.kind FROM "references" r
      JOIN bindings b ON b.reference_id = r.id
      LEFT JOIN symbols s ON s.id = b.resolved_symbol_id
      WHERE r.name = 'run' AND r.is_write = 0 ORDER BY r.kind
    `)
        .values(),
    ).toEqual([
      ["type", "interface"],
      ["value", "function"],
    ]);
  });

  it("ignores deferred calls inside namespace initializers", async () => {
    for (const body of [
      "export const fn = function () { sideEffect(); };",
      "export class C { get value() { return sideEffect(); } }",
    ]) {
      using db = await indexNamespace(`namespace N { ${body} }`);
      expect(
        db
          .query(
            "SELECT has_side_effects FROM files WHERE path = 'src/namespace.ts'",
          )
          .values(),
      ).toEqual([[0]]);
    }
    // An anonymous scope is not told apart from an IIFE, which does run at
    // load, so these keep the module-level answer.
    for (const body of [
      "export const method = { run() { sideEffect(); } };",
      "export const obj = { run: () => { sideEffect(); } };",
    ]) {
      using db = await indexNamespace(`namespace N { ${body} }`);
      expect(
        db
          .query(
            "SELECT has_side_effects FROM files WHERE path = 'src/namespace.ts'",
          )
          .values(),
      ).toEqual([[1]]);
    }
  });

  it("resolves heritage across merged namespace declarations", async () => {
    using db = await indexNamespace(`
namespace N { export class Base {} }
namespace N { export class Child extends Base {} }
`);
    expect(
      db
        .query(`
      SELECT h.resolution_kind, s.name FROM type_heritage h
      LEFT JOIN symbols s ON s.id = h.base_symbol_id
      WHERE h.child_name = 'Child'
    `)
        .values(),
    ).toEqual([["same-file", "Base"]]);
  });

  it("keeps quoted ambient modules out of identifier bindings", async () => {
    using db = await indexNamespace(`
declare module "foo" { export function api(): void; }
const foo = 1;
function run() { return foo; }
`);
    expect(
      db
        .query("SELECT kind FROM symbols WHERE name = 'foo' ORDER BY id")
        .values(),
    ).toEqual([["namespace"], ["const"]]);
    expect(
      db
        .query(`
      SELECT r.is_write, s.kind FROM "references" r
      JOIN bindings b ON b.reference_id = r.id
      LEFT JOIN symbols s ON s.id = b.resolved_symbol_id
      WHERE r.name = 'foo' ORDER BY r.line_start
    `)
        .values(),
    ).toEqual([
      [1, "const"],
      [0, "const"],
    ]);
  });

  it("does not treat global augmentation declarations as file exports", async () => {
    using db = await indexNamespace(`
export {};
export interface Real {}
declare global {
  interface Array<T> { custom: string }
  export interface Window { extra: string }
}
declare namespace Ambient {
  interface Options {}
}
`);
    expect(
      db
        .query(
          "SELECT name, is_exported FROM symbols WHERE name IN ('Real', 'Array', 'Options', 'Window') ORDER BY id",
        )
        .values(),
    ).toEqual([
      ["Real", 1],
      ["Array", 0],
      ["Window", 0],
      ["Options", 1],
    ]);
  });

  it("keeps a global augmentation namespace out of a file-local namespace", async () => {
    using db = await indexNamespace(`
declare global {
  namespace Registry { export const token: number }
}
const token = 1;
export namespace Registry { export const local = token; }
`);
    // The augmentation declares a global `Registry`; the file-local one is a
    // different declaration space, so its body reaches the module-level
    // `token` instead of the global member of the same name.
    expect(
      db
        .query(`
      SELECT r.line_start, s.line_start AS target_line, s.parent_name
      FROM "references" r
      JOIN bindings b ON b.reference_id = r.id
      LEFT JOIN symbols s ON s.id = b.resolved_symbol_id
      WHERE r.name = 'token' AND r.line_start = 6
    `)
        .values(),
    ).toEqual([[6, 5, null]]);
    expect(
      db
        .query(
          "SELECT signature FROM symbols WHERE name = 'Registry' ORDER BY id",
        )
        .values(),
    ).toEqual([["global namespace Registry"], ["namespace Registry"]]);
  });

  it("resolves a qualified base published by a same-name export list", async () => {
    writeFileSync(
      join(projectRoot, "src", "provider.ts"),
      "namespace API {\n  export class Base {}\n}\nexport { API };\n",
    );
    writeFileSync(
      join(projectRoot, "src", "consumer.ts"),
      'import { API } from "./provider";\nexport class Child extends API.Base {}\n',
    );
    const env = { CODEMAP_ROOT: projectRoot };
    expect((await runCli(["--full"], env)).exitCode).toBe(0);
    using db = new Database(join(projectRoot, ".codemap/index.db"), {
      readonly: true,
    });
    // `export { API }` publishes the declaration under its own name: the export
    // row is what carries the publication, so the group flag is set.
    expect(
      db
        .query(
          "SELECT is_exported FROM symbols WHERE name = 'API' AND kind = 'namespace'",
        )
        .values(),
    ).toEqual([[1]]);
    expect(
      db
        .query(`
      SELECT h.resolution_kind, h.base_file_path, s.name, s.line_start
      FROM type_heritage h LEFT JOIN symbols s ON s.id = h.base_symbol_id
      WHERE h.child_name = 'Child'
    `)
        .values(),
    ).toEqual([["imported", "src/provider.ts", "Base", 2]]);
  });

  it("resolves qualified heritage to the namespace member", async () => {
    using db = await indexNamespace(`
export namespace API {
  export class Base {}
  export interface Contract {}
}
export class Base {}
export interface Contract {}
export class Child extends API.Base {}
export interface Shape extends API.Contract {}
`);
    expect(
      db
        .query(`
      SELECT th.child_name, th.resolution_kind, s.parent_name, s.kind
      FROM type_heritage th LEFT JOIN symbols s ON s.id = th.base_symbol_id
      WHERE th.child_name IN ('Child', 'Shape')
      ORDER BY th.child_name
    `)
        .values(),
    ).toEqual([
      ["Child", "same-file", "API", "class"],
      ["Shape", "same-file", "API", "interface"],
    ]);
  });

  it("binds augmentation references to the enclosing module, not the file", async () => {
    using db = await indexNamespace(`
type Config = { fileLevel: true };
declare module "pkg" {
  type Config = { moduleLevel: true };
  global {
    interface Array<T> { config: Config }
  }
}
`);
    expect(
      db
        .query(`
      SELECT r.line_start, s.line_start
      FROM "references" r
      JOIN bindings b ON b.reference_id = r.id
      JOIN symbols s ON s.id = b.resolved_symbol_id
      WHERE r.file_path = 'src/namespace.ts' AND r.name = 'Config'
      ORDER BY r.line_start
    `)
        .values(),
    ).toEqual([[6, 4]]);
  });

  it("places nested global augmentations at module scope", async () => {
    using db = await indexNamespace(`
declare module "x" { global { interface GlobalThing {} } }
const x: GlobalThing = {};
`);
    expect(
      db
        .query(`
      SELECT parent_name, scope_local_id FROM symbols WHERE name = 'GlobalThing'
    `)
        .values(),
    ).toEqual([[null, 0]]);
    expect(
      db
        .query(`
      SELECT b.resolution_kind, s.name FROM "references" r
      JOIN bindings b ON b.reference_id = r.id
      LEFT JOIN symbols s ON s.id = b.resolved_symbol_id
      WHERE r.name = 'GlobalThing' AND r.kind = 'type'
    `)
        .values(),
    ).toEqual([["same-file", "GlobalThing"]]);
  });

  it("counts side effects in namespace initializers", async () => {
    using db = await indexNamespace(
      "namespace N { export const value = sideEffect(); }",
    );
    expect(
      db
        .query(`
      SELECT has_side_effects FROM files WHERE path = 'src/namespace.ts'
    `)
        .values(),
    ).toEqual([[1]]);
  });

  it("resolves heritage in the child's namespace", async () => {
    using db = await indexNamespace(`
namespace N { export class Base {} export class Child extends Base {} }
export class Base {}
`);
    expect(
      db
        .query(`
      SELECT h.resolution_kind, s.parent_name FROM type_heritage h
      LEFT JOIN symbols s ON s.id = h.base_symbol_id
      WHERE h.child_name = 'Child'
    `)
        .values(),
    ).toEqual([["same-file", "N"]]);
  });

  it("resolves same-line heritage for homonymous children in sibling namespaces", async () => {
    using db = await indexNamespace(
      "namespace A { export class One {} export class Child extends One {} } namespace B { export class Two {} export class Child extends Two {} }",
    );
    expect(
      db
        .query(`
      SELECT h.resolution_kind, s.parent_name, s.name FROM type_heritage h
      LEFT JOIN symbols s ON s.id = h.base_symbol_id
      WHERE h.child_name = 'Child' ORDER BY h.base_simple_name
    `)
        .values(),
    ).toEqual([
      ["same-file", "A", "One"],
      ["same-file", "B", "Two"],
    ]);
  });

  it("keeps a private nested namespace out of a sibling block's exported one", async () => {
    // TypeScript merges the two `Outer` blocks but not their `API`
    // declarations: a private `API` stays local to its block, so the exported
    // `API` neither sees its `run` nor publishes it, and the module-level `run`
    // is what the body reaches.
    using db = await indexNamespace(`
namespace Outer {
  namespace API {
    export function helper() {}
    export class Base {}
  }
}
namespace Outer {
  export namespace API {
    export function f() { helper(); }
  }
}
function helper() {}
export class Child extends Outer.API.Base {}
`);
    expect(
      db
        .query(`
      SELECT c.caller_scope, c.callee_name, s.line_start
      FROM calls c LEFT JOIN symbols s ON s.id = c.callee_symbol_id
      WHERE c.callee_name = 'helper'
    `)
        .values(),
    ).toEqual([["Outer.API.f", "helper", 13]]);
    expect(
      db
        .query(`
      SELECT h.child_name, h.resolution_kind, h.base_file_path
      FROM type_heritage h WHERE h.child_name = 'Child'
    `)
        .values(),
    ).toEqual([["Child", "qualified-unresolved", null]]);
  });

  it("resolves an imported default class merged with a namespace", async () => {
    writeFileSync(
      join(projectRoot, "src", "consumer.ts"),
      'import N from "./namespace"; class Derived extends N {}',
    );
    using db = await indexNamespace(
      "class N {} namespace N { export const x = 1; } export default N;",
    );
    expect(
      db
        .query(`
      SELECT kind, is_default_export FROM symbols
      WHERE name = 'N' AND file_path = 'src/namespace.ts' ORDER BY kind
    `)
        .values(),
    ).toEqual([
      ["class", 1],
      ["namespace", 1],
    ]);
    expect(
      db
        .query(`
      SELECT h.resolution_kind, s.kind FROM type_heritage h
      LEFT JOIN symbols s ON s.id = h.base_symbol_id
      WHERE h.child_name = 'Derived'
    `)
        .values(),
    ).toEqual([["imported", "class"]]);
  });

  it("marks a namespace exported as the file default", async () => {
    using db = await indexNamespace(
      "namespace N { export function helper() {} } export default N;",
    );
    expect(
      db
        .query(`
      SELECT is_exported, is_default_export FROM symbols WHERE name = 'N'
    `)
        .values(),
    ).toEqual([[1, 1]]);
  });

  it("resolves value and type references across merged namespaces", async () => {
    using db = await indexNamespace(`
namespace N { export interface run {} }
namespace N { export function run() {} }
namespace N { export function go() { run(); } export type Run = run; }
`);
    expect(
      db
        .query(`
      SELECT s.kind FROM calls c LEFT JOIN symbols s ON s.id = c.callee_symbol_id
      WHERE c.callee_name = 'run'
    `)
        .values(),
    ).toEqual([["function"]]);
    expect(
      db
        .query(`
      SELECT s.kind FROM "references" r JOIN bindings b ON b.reference_id = r.id
      LEFT JOIN symbols s ON s.id = b.resolved_symbol_id
      WHERE r.name = 'run' AND r.kind = 'type'
    `)
        .values(),
    ).toEqual([["interface"]]);
  });

  it("resolves exported members across merged declarations and keeps private members local", async () => {
    using db = await indexNamespace(`
namespace A {
  function privateHelper() {}
  export function helper() { privateHelper(); later(); }
}
namespace A {
  export function later() {}
  export function go() { helper(); privateHelper(); }
}
namespace A.Inner { export function nested() {} }
namespace A {
  export namespace Inner { export function go() { nested(); } }
  namespace Private { export function hidden() {} }
}
namespace A {
  namespace Private { export function go() { hidden(); } }
}
namespace Other {
  export function go() { helper(); }
}
`);
    expect(
      db
        .query(`
      SELECT c.caller_scope, c.callee_name, s.line_start
      FROM calls c LEFT JOIN symbols s ON s.id = c.callee_symbol_id
      ORDER BY c.line_start, c.column_start
    `)
        .values(),
    ).toEqual([
      ["A.helper", "privateHelper", 3],
      ["A.helper", "later", 7],
      ["A.go", "helper", 4],
      ["A.go", "privateHelper", null],
      ["A.Inner.go", "nested", 10],
      ["A.Private.go", "hidden", null],
      ["Other.go", "helper", null],
    ]);
  });

  it("exports each binding in explicit and ambient destructuring declarations", async () => {
    using db = await indexNamespace(`
namespace N {
  export const { x, pair: [y] } = { x: 1, pair: [2] };
  const [local] = [3];
}
declare namespace Ambient {
  const { implicit } = { implicit: 1 };
}
`);
    expect(
      db
        .query(`
      SELECT name, is_exported FROM symbols
      WHERE kind = 'const' ORDER BY id
    `)
        .values(),
    ).toEqual([
      ["x", 1],
      ["y", 1],
      ["local", 0],
      ["implicit", 1],
    ]);
  });

  it("resolves an overloaded namespace function to its implementation", async () => {
    using db = await indexNamespace(`
namespace N {
  export function helper(x: string): string;
  export function helper(x: number): number;
  export function helper(x: string | number) { return x; }
  export function go() { return helper(1); }
}
declare namespace Ambient { function standalone(): void; }
`);
    expect(
      db
        .query(`
      SELECT s.line_start, s.body_line_count
      FROM calls c JOIN symbols s ON s.id = c.callee_symbol_id
      WHERE c.callee_name = 'helper'
    `)
        .values(),
    ).toEqual([[5, 1]]);
    expect(
      db
        .query(`
      SELECT body_line_count FROM symbols WHERE name = 'standalone'
    `)
        .values(),
    ).toEqual([[null]]);
  });

  it("marks the local declarations selected by ambient export lists and defaults", async () => {
    using db = await indexNamespace(`
declare module "named" {
  const selected: string;
  const privateMember: string;
  export { selected as publicName };
}
declare module "defaulted" {
  const selected: string;
  const privateMember: string;
  export default selected;
}
`);
    expect(
      db
        .query(`
      SELECT parent_name, name, is_exported, is_default_export FROM symbols
      WHERE kind = 'const' ORDER BY id
    `)
        .values(),
    ).toEqual([
      ["named", "selected", 1, 0],
      ["named", "privateMember", 0, 0],
      ["defaulted", "selected", 1, 1],
      ["defaulted", "privateMember", 0, 0],
    ]);
  });

  it("records parameters and resolves type parameters in bodyless ambient functions", async () => {
    using db = await indexNamespace(`
declare namespace N {
  function f<T>(x: T): T;
  const sibling: string;
}
`);
    expect(
      db
        .query(`
      SELECT p.name, sc.kind, sc.owner_symbol_name
      FROM function_params p JOIN symbols s
        ON s.file_path = p.file_path AND s.line_start = p.line_start
        AND s.name_column_start = p.column_start AND s.kind = 'param'
      JOIN scopes sc
        ON sc.file_path = s.file_path AND sc.local_id = s.scope_local_id
      WHERE p.owner_name = 'f'
    `)
        .values(),
    ).toEqual([["x", "function", "f"]]);
    expect(
      db
        .query(`
      SELECT s.kind FROM bindings b JOIN "references" r
        ON r.id = b.reference_id LEFT JOIN symbols s ON s.id = b.resolved_symbol_id
      WHERE r.name = 'T' AND r.kind = 'type'
      ORDER BY r.column_start
    `)
        .values(),
    ).toEqual([["type-param"], ["type-param"]]);
    expect(
      db
        .query(`
      SELECT parent_name FROM symbols WHERE name = 'sibling'
    `)
        .values(),
    ).toEqual([["N"]]);
  });

  it("shows members under their namespace and resolves calls in lexical scope", async () => {
    writeFileSync(
      join(projectRoot, "src", "namespace.ts"),
      [
        "export function helper() {}",
        "export namespace Outer {",
        "  function helper() {}",
        "  export function inside() { helper(); }",
        "  export namespace Inner { export const nested = 1; }",
        "}",
        "export function outside() { helper(); }",
        "namespace A.B.C { export const dotted = 1; }",
        "declare namespace Ambient {",
        "  function declared(): void;",
        "  interface Options {}",
        "  namespace AmbientNested { interface NestedOptions {} }",
        "}",
        'declare module "external" { type Member = string; }',
        "declare global { interface GlobalOptions {} }",
        'declare module "selective" {',
        "  const selected: string;",
        "  interface PrivateOptions {}",
        "  export default selected;",
        "}",
      ].join("\n"),
    );
    const env = { CODEMAP_ROOT: projectRoot };
    expect((await runCli(["--full"], env)).exitCode).toBe(0);

    const outer = await runCli(
      ["show", "Outer", "--kind", "namespace", "--json"],
      env,
    );
    expect(outer.exitCode).toBe(0);
    expect(JSON.parse(outer.out).matches).toMatchObject([
      { name: "Outer", kind: "namespace", parent_name: null, is_exported: 1 },
    ]);

    const helper = await runCli(["show", "helper", "--json"], env);
    expect(helper.exitCode).toBe(0);
    expect(JSON.parse(helper.out).matches).toMatchObject([
      { parent_name: null, is_exported: 1 },
      { parent_name: "Outer", is_exported: 0 },
    ]);
    expect((await runCli(["show", "helper"], env)).out).toContain("in Outer");

    using db = new Database(join(projectRoot, ".codemap/index.db"), {
      readonly: true,
    });
    expect(
      db
        .query(`
      SELECT name, is_exported FROM symbols
      WHERE name IN ('declared', 'Options', 'AmbientNested', 'NestedOptions', 'Member', 'GlobalOptions', 'PrivateOptions')
      ORDER BY id
    `)
        .values(),
    ).toEqual([
      ["declared", 1],
      ["Options", 1],
      ["AmbientNested", 1],
      ["NestedOptions", 1],
      ["Member", 1],
      ["GlobalOptions", 0],
      ["PrivateOptions", 0],
    ]);
    expect(
      db
        .query(`
      SELECT name, kind, parent_name FROM symbols
      WHERE name IN ('Inner', 'nested', 'A', 'B', 'C', 'dotted', 'Ambient', 'declared', 'external', 'Member')
      ORDER BY id
    `)
        .values(),
    ).toEqual([
      ["Inner", "namespace", "Outer"],
      ["nested", "const", "Inner"],
      ["A", "namespace", null],
      ["B", "namespace", "A"],
      ["C", "namespace", "B"],
      ["dotted", "const", "C"],
      ["Ambient", "namespace", null],
      ["declared", "function", "Ambient"],
      ["external", "namespace", null],
      ["Member", "type", "external"],
    ]);
    expect(
      db
        .query(
          `SELECT name FROM "references" WHERE file_path = 'src/namespace.ts' AND line_start = 8`,
        )
        .values(),
    ).toEqual([["dotted"]]);
    expect(
      db
        .query(`
      SELECT c.caller_scope, s.line_start FROM calls c
      JOIN symbols s ON s.id = c.callee_symbol_id
      WHERE c.callee_name = 'helper'
      ORDER BY c.line_start
    `)
        .values(),
    ).toEqual([
      ["Outer.inside", 3],
      ["outside", 1],
    ]);
  });

  function useOldScopesConstraint(dbPath: string) {
    using db = new Database(dbPath);
    const row = db
      .query<{ sql: string }, []>(
        "SELECT sql FROM sqlite_schema WHERE name = 'scopes'",
      )
      .get();
    if (!row) throw new Error("Missing scopes table");
    // The stored DDL is the CREATE TABLE text, so the replacement has to match
    // it exactly (`,'namespace'` — no space after the comma). A silent miss
    // would leave the current constraint and the rebuild check would never
    // fire, so assert the downgrade reached the intended state.
    const oldSql = row.sql.replace(",'namespace'", "");
    if (oldSql === row.sql) {
      throw new Error(`scopes DDL has no ,'namespace' to drop: ${row.sql}`);
    }
    db.run("CREATE TEMP TABLE old_scopes AS SELECT * FROM scopes");
    db.run("DROP TABLE scopes");
    db.run(oldSql);
    db.run("INSERT INTO scopes SELECT * FROM old_scopes");
    const downgraded = db
      .query<{ sql: string }, []>(
        "SELECT sql FROM sqlite_schema WHERE name = 'scopes'",
      )
      .get();
    if (downgraded?.sql.includes("'namespace'")) {
      throw new Error(`scopes DDL still accepts namespace: ${downgraded.sql}`);
    }
    expect(() =>
      db.run(
        "INSERT INTO scopes (file_path, local_id, kind, parent_local_id, line_start, line_end, owner_symbol_name) VALUES ('nope.ts', 1, 'namespace', 0, 1, 1, 'N')",
      ),
    ).toThrow();
  }

  function dropHeritageScopeColumn(dbPath: string) {
    using db = new Database(dbPath);
    db.run("ALTER TABLE type_heritage DROP COLUMN child_scope_local_id");
    // `ALTER TABLE … DROP COLUMN` fails when an index, constraint, trigger or
    // view still names the column; the pragma proves it is gone.
    expect(
      db
        .query("SELECT name FROM pragma_table_info('type_heritage')")
        .values()
        .flat(),
    ).not.toContain("child_scope_local_id");
  }

  it.each([
    { mode: "--full", args: ["--full"] },
    { mode: "--files", args: ["--files", "src/namespace.ts"] },
  ])(
    "rebuilds a v41 index whose heritage table lacks the scope column once via $mode",
    async ({ args }) => {
      const dbPath = join(projectRoot, ".codemap/index.db");
      const env = { CODEMAP_ROOT: projectRoot };
      writeFileSync(
        join(projectRoot, "src", "namespace.ts"),
        "export namespace API { export class Base {} }\n",
      );
      writeFileSync(
        join(projectRoot, "src", "consumer.ts"),
        'import { API } from "./namespace";\nexport class Child extends API.Base {}\n',
      );
      expect((await runCli(["--full"], env)).exitCode).toBe(0);
      dropHeritageScopeColumn(dbPath);

      // `--files` reaches the heritage SQL only after this same-version rebuild:
      // the missing column is a schema change, not a resolution input.
      const rebuilt = await runCli(args, env);
      expect(rebuilt.exitCode).toBe(0);
      expect(rebuilt.err).toContain("rebuilding");

      // The first `--files` run must already leave the consumer resolved: a
      // later pass over `consumer.ts` could repair it, so assert the target
      // (name, kind and file — not just the provider path) before that run.
      const target = () => {
        using db = new Database(dbPath, { readonly: true });
        expect(
          db
            .query("SELECT name FROM pragma_table_info('type_heritage')")
            .values()
            .flat(),
        ).toContain("child_scope_local_id");
        return db
          .query(`
          SELECT h.resolution_kind, h.base_file_path, s.name, s.kind, s.file_path
          FROM type_heritage h
          LEFT JOIN symbols s ON s.id = h.base_symbol_id
          WHERE h.child_name = 'Child'
        `)
          .values();
      };
      expect(target()).toEqual([
        ["imported", "src/namespace.ts", "Base", "class", "src/namespace.ts"],
      ]);

      const next = await runCli(["--files", "src/consumer.ts"], env);
      expect(next.exitCode).toBe(0);
      expect(next.err).not.toContain("rebuilding");
      // The second run rebuilds nothing, so the target is the first run's.
      expect(target()).toEqual([
        ["imported", "src/namespace.ts", "Base", "class", "src/namespace.ts"],
      ]);
    },
  );

  it.each([
    { mode: "--full", args: ["--full"] },
    { mode: "--files", args: ["--files", "src/namespace.ts"] },
  ])(
    "rebuilds a v41 index with the old scopes constraint once via $mode",
    async ({ args }) => {
      const dbPath = join(projectRoot, ".codemap/index.db");
      const env = { CODEMAP_ROOT: projectRoot };
      writeFileSync(
        join(projectRoot, "src", "namespace.ts"),
        "namespace Outer {}",
      );
      useOldScopesConstraint(dbPath);
      const rebuilt = await runCli(args, env);
      expect(rebuilt.exitCode).toBe(0);
      expect(rebuilt.err).toContain("rebuilding");
      const next = await runCli(["--files", "src/namespace.ts"], env);
      expect(next.exitCode).toBe(0);
      expect(next.err).not.toContain("rebuilding");
      using db = new Database(dbPath, { readonly: true });
      expect(
        db.query("SELECT name FROM symbols ORDER BY name").values(),
      ).toEqual([["Outer"], ["entryFn"]]);
      expect(
        db
          .query("SELECT value FROM meta WHERE key = 'schema_version'")
          .values(),
      ).toEqual([[String(SCHEMA_VERSION)]]);
    },
  );

  it("refuses churn ingestion on an older v41 index and preserves its data", async () => {
    const dbPath = join(projectRoot, ".codemap/index.db");
    writeFileSync(join(projectRoot, "churn.json"), "[]");
    useOldScopesConstraint(dbPath);

    // Snapshot before the command from its own connection: keeping this
    // handle open would keep reading the replaced inode after a rebuild.
    const before = (() => {
      using db = new Database(dbPath, { readonly: true });
      return {
        scopes: db
          .query("SELECT * FROM scopes ORDER BY file_path, local_id")
          .all(),
        symbols: db.query("SELECT * FROM symbols ORDER BY id").all(),
      };
    })();
    expect(before.scopes.length).toBeGreaterThan(0);
    expect(before.symbols.length).toBeGreaterThan(0);

    const ingest = await runCli(["ingest-churn", "churn.json", "--json"], {
      CODEMAP_ROOT: projectRoot,
    });
    expect(ingest.exitCode).toBe(1);
    expect(ingest.err).toContain("index is from an older build");

    {
      using db = new Database(dbPath, { readonly: true });
      expect(
        db.query("SELECT * FROM scopes ORDER BY file_path, local_id").all(),
      ).toEqual(before.scopes);
      expect(db.query("SELECT * FROM symbols ORDER BY id").all()).toEqual(
        before.symbols,
      );
    }

    // One `codemap --full` is the whole migration: the retry needs no further
    // step. The fixture's churn payload is empty, so give it an indexed row.
    writeFileSync(
      join(projectRoot, "src", "namespace.ts"),
      "namespace Outer {}\n",
    );
    const rebuilt = await runCli(["--full"], { CODEMAP_ROOT: projectRoot });
    expect(rebuilt.exitCode).toBe(0);
    writeFileSync(
      join(projectRoot, "churn.json"),
      JSON.stringify([
        {
          file_path: "src/namespace.ts",
          commit_count: 2,
          weighted_commits: 1,
          lines_added: 3,
          lines_removed: 0,
          last_commit_at: null,
          churn_trend: null,
          computed_at: "2026-06-10T00:00:00Z",
        },
      ]),
    );
    const retried = await runCli(["ingest-churn", "churn.json", "--json"], {
      CODEMAP_ROOT: projectRoot,
    });
    expect(retried.exitCode).toBe(0);
  });
});

describe("export identifiers bind in both lookup spaces", () => {
  async function indexExports(source: string) {
    writeFileSync(join(projectRoot, "src", "exports.ts"), source);
    const indexed = await runCli(["--full"], { CODEMAP_ROOT: projectRoot });
    expect(indexed.exitCode).toBe(0);
    return new Database(join(projectRoot, ".codemap/index.db"), {
      readonly: true,
    });
  }

  const declarations = [
    "interface Shape { id: string }",
    "type Alias = number;",
    "function valueFn() {}",
    "export { Shape, Alias, valueFn };",
    "export default Shape;",
  ].join("\n");

  it("resolves interface, type-alias and value names at export sites", async () => {
    using db = await indexExports(declarations);
    expect(
      db
        .query(`
      SELECT r.name, b.resolution_kind, s.name, s.kind
      FROM "references" r
      LEFT JOIN bindings b ON b.reference_id = r.id
      LEFT JOIN symbols s ON s.id = b.resolved_symbol_id
      WHERE r.file_path = 'src/exports.ts' AND r.line_start IN (4, 5)
      ORDER BY r.line_start, r.column_start
    `)
        .values(),
    ).toEqual([
      ["Shape", "same-file", "Shape", "interface"],
      ["Alias", "same-file", "Alias", "type"],
      ["valueFn", "same-file", "valueFn", "function"],
      ["Shape", "same-file", "Shape", "interface"],
    ]);
  });

  it("keeps a same-named value as the export target when both spaces match", async () => {
    using db = await indexExports(
      [
        "type Pair = number;",
        "function Pair() {}",
        "export { Pair };",
        "export default Pair;",
      ].join("\n"),
    );
    expect(
      db
        .query(`
      SELECT r.line_start, b.resolution_kind, s.kind
      FROM "references" r
      JOIN bindings b ON b.reference_id = r.id
      JOIN symbols s ON s.id = b.resolved_symbol_id
      WHERE r.file_path = 'src/exports.ts' AND r.name = 'Pair'
      ORDER BY r.line_start
    `)
        .values(),
    ).toEqual([
      [3, "same-file", "function"],
      [4, "same-file", "function"],
    ]);
  });

  it("includes both export sites in rename-preview", async () => {
    using _db = await indexExports(declarations);
    const preview = await runCli(
      [
        "query",
        "--recipe",
        "rename-preview",
        "--params",
        "old=Shape,new=RenamedShape",
        "--json",
      ],
      { CODEMAP_ROOT: projectRoot },
    );
    expect(preview.exitCode).toBe(0);
    const rows = JSON.parse(preview.out) as {
      file_path: string;
      line_start: number;
      location_kind: string;
    }[];
    expect(
      rows
        .filter((row) => row.file_path === "src/exports.ts")
        .map((row) => [row.line_start, row.location_kind]),
    ).toEqual([
      [1, "definition"],
      [4, "reference"],
      [5, "reference"],
    ]);
  });
});
