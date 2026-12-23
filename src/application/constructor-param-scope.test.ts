/**
 * #384: constructor parameters bind inside the constructor body only.
 *
 * `symbols.ts` used to file them at the class scope, so `bindings-engine`
 * resolved a same-named reference in a *sibling* method to the constructor
 * parameter instead of the module binding. They now live on the constructor's
 * own method scope, which is what JavaScript's scope chain gives: a sibling
 * method never sees them, and parameter properties are reached as `this.x`.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";

import { resolveCodemapConfig } from "../config";
import {
  createTables,
  insertExports,
  insertFile,
  insertImportsWithSpecifiers,
  insertReferences,
  insertScopes,
  insertSymbols,
  closeDb,
  openDb,
} from "../db";
import type { ImportRow, SymbolRow } from "../db";
import { hashContent } from "../hash";
import { extractFileData } from "../parser";
import { configureResolver } from "../resolver";
import { initCodemap } from "../runtime";
import { openCodemapDatabase } from "../sqlite-db";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";
import { resolveBindings } from "./bindings-engine";
import { executeQuery } from "./query-engine";
import type { QueryBindValue } from "./query-engine";
import { runCodemapIndex } from "./run-index";
import type { RunIndexOptions } from "./run-index";

installCodemapTestTeardown();

const BUS_FILE = "src/bus.ts";

/** A resolvable import target: `bus` is a real module-level export. */
const BUS_SOURCE = `export class Bus {
  on(_event: string, _listener: () => void): void {}
}

export const bus = new Bus();
`;

interface ResolvedReference {
  file_path: string;
  name: string;
  line: number;
  column_start: number;
  reference_kind: string;
  resolution_kind: string;
  target_file: string | null;
  target_name: string | null;
  target_kind: string | null;
  target_scope_local_id: number | null;
}

/** Same-directory `./x` resolution — enough for these single-directory files. */
function resolveImport(from: string, source: string): string | null {
  if (!source.startsWith("./")) return null;
  return posix.join(posix.dirname(from), `${source.slice(2)}.ts`);
}

/**
 * Index `files` into an in-memory database the way the indexer does, then read
 * every reference back with its binding.
 */
function resolveProject(files: Record<string, string>): {
  references: ResolvedReference[];
  symbols: Map<string, SymbolRow>;
  /** First value-space reference on the line (value references only). */
  at: (
    file_path: string,
    name: string,
    line: number,
  ) => ResolvedReference | undefined;
  valueRefsAt: (
    file_path: string,
    name: string,
    line: number,
  ) => ResolvedReference[];
  valueRefAtColumn: (
    file_path: string,
    name: string,
    line: number,
    column_start: number,
  ) => ResolvedReference | undefined;
  memberRefsAt: (
    file_path: string,
    name: string,
    line: number,
  ) => ResolvedReference[];
} {
  const db = openCodemapDatabase(":memory:");
  try {
    createTables(db);
    const rows: SymbolRow[] = [];
    for (const [path, source] of Object.entries(files)) {
      insertFile(db, {
        path,
        content_hash: "h",
        size: 1,
        line_count: source.split("\n").length,
        language: "ts",
        last_modified: 0,
        indexed_at: 0,
      });
    }
    for (const [path, source] of Object.entries(files)) {
      const data = extractFileData(`/proj/${path}`, source, path);
      const imports: ImportRow[] = data.imports.map((imp) => ({
        ...imp,
        resolved_path: resolveImport(path, imp.source),
      }));
      insertSymbols(db, data.symbols);
      insertScopes(db, data.scopes);
      insertReferences(db, data.references);
      insertImportsWithSpecifiers(db, imports, data.importSpecifiers);
      insertExports(db, data.exports);
      rows.push(...data.symbols);
    }

    const bindings = new Map(
      resolveBindings(db).map((binding) => [binding.reference_id, binding]),
    );
    const references = db
      .query<{
        id: number;
        file_path: string;
        name: string;
        line_start: number;
        column_start: number;
        kind: string;
      }>(
        `SELECT id, file_path, name, line_start, column_start, kind FROM "references" ORDER BY id`,
      )
      .all()
      .map((ref) => {
        const binding = bindings.get(ref.id);
        const target = binding?.resolved_symbol_id
          ? (db
              .query<{
                file_path: string;
                name: string;
                kind: string;
                scope_local_id: number;
              }>(
                "SELECT file_path, name, kind, scope_local_id FROM symbols WHERE id = ?",
              )
              .get(binding.resolved_symbol_id) ?? null)
          : null;
        return {
          file_path: ref.file_path,
          name: ref.name,
          line: ref.line_start,
          column_start: ref.column_start,
          reference_kind: ref.kind,
          resolution_kind: binding?.resolution_kind ?? "missing",
          target_file: target?.file_path ?? null,
          target_name: target?.name ?? null,
          target_kind: target?.kind ?? null,
          target_scope_local_id: target?.scope_local_id ?? null,
        };
      });
    const valueRefsAt = (file_path: string, name: string, line: number) =>
      references.filter(
        (ref) =>
          ref.file_path === file_path &&
          ref.name === name &&
          ref.line === line &&
          ref.reference_kind === "value",
      );
    return {
      references,
      symbols: new Map(
        rows.map((row) => [`${row.name}@${row.line_start}`, row]),
      ),
      at: (file_path, name, line) => valueRefsAt(file_path, name, line)[0],
      valueRefsAt,
      valueRefAtColumn: (file_path, name, line, column_start) =>
        valueRefsAt(file_path, name, line).find(
          (ref) => ref.column_start === column_start,
        ),
      memberRefsAt: (file_path, name, line) =>
        references.filter(
          (ref) =>
            ref.file_path === file_path &&
            ref.name === name &&
            ref.line === line &&
            ref.reference_kind === "member",
        ),
    };
  } finally {
    db.close();
  }
}

const IMPORT_STUB = `import { bus } from "./bus";\n`;

describe("#384 constructor parameters scope to the constructor", () => {
  it("binds a sibling method's reference to the module import", () => {
    const { at } = resolveProject({
      [BUS_FILE]: BUS_SOURCE,
      "src/service.ts": `${IMPORT_STUB}export class Service {
  constructor(bus: number) { void bus; }
  wire() { bus.on("x", () => {}); }
}
`,
    });

    const sibling = at("src/service.ts", "bus", 4);
    expect(sibling?.resolution_kind).toBe("imported");
    expect(sibling?.target_file).toBe(BUS_FILE);
    expect(sibling?.target_name).toBe("bus");
    expect(sibling?.target_kind).toBe("const");
  });

  it("binds the reference inside the constructor body to the parameter", () => {
    // The declaration and the use sit on separate lines: line 3's value-space
    // reference is the parameter's own declaration span, line 4's is the body
    // use, so the body assertion cannot be satisfied by the declaration.
    const bodyUse = `    bus.start();`;
    const { at, valueRefsAt } = resolveProject({
      [BUS_FILE]: BUS_SOURCE,
      "src/service.ts": `${IMPORT_STUB}export class Service {
  constructor(bus: { start(): void }) {
${bodyUse}
  }
}
`,
    });

    const declaration = valueRefsAt("src/service.ts", "bus", 3);
    expect(declaration).toHaveLength(1);
    const inside = at("src/service.ts", "bus", 4);
    expect(valueRefsAt("src/service.ts", "bus", 4)).toHaveLength(1);
    // The column pins the body use, not the declaration span on line 3.
    expect(inside?.column_start).toBe(bodyUse.indexOf("bus"));
    expect(inside?.resolution_kind).toBe("same-file");
    expect(inside?.target_kind).toBe("param");
    expect(inside?.target_name).toBe("bus");
    expect(inside?.target_file).toBe("src/service.ts");
  });

  it("keeps parameter properties on the `this.x` path", () => {
    const { at, memberRefsAt, valueRefAtColumn, valueRefsAt } = resolveProject({
      [BUS_FILE]: BUS_SOURCE,
      "src/service.ts": `${IMPORT_STUB}export class Service {
  constructor(private bus: { start(): void }) { bus.start(); }
  wire() { this.bus.on("x", () => {}); }
  local() { bus.on("y", () => {}); }
}
`,
    });

    // `this.bus` is a member reference, never a value binding — and it is
    // really there: deleting it from the fixture empties this list.
    const members = memberRefsAt("src/service.ts", "bus", 4);
    expect(members).toHaveLength(1);
    expect(members[0]?.resolution_kind).toBe("missing");
    expect(members[0]?.target_kind).toBeNull();
    expect(members[0]?.target_file).toBeNull();
    expect(valueRefsAt("src/service.ts", "bus", 4)).toEqual([]);
    // Inside the constructor the bare name still binds the parameter.
    // Line 3 holds the `private bus` declaration (column 22) and the body's
    // `bus.start()` use (column 48): pin the use so the declaration span
    // cannot satisfy this assertion.
    expect(valueRefsAt("src/service.ts", "bus", 3)).toHaveLength(2);
    const paramPropertyUse = valueRefAtColumn("src/service.ts", "bus", 3, 48);
    expect(paramPropertyUse?.column_start).toBe(48);
    expect(paramPropertyUse?.resolution_kind).toBe("same-file");
    expect(paramPropertyUse?.target_kind).toBe("param");
    // A sibling method's bare name is the import, not the parameter property.
    expect(at("src/service.ts", "bus", 5)?.resolution_kind).toBe("imported");
    expect(at("src/service.ts", "bus", 5)?.target_file).toBe(BUS_FILE);
  });

  it("does not leak the parameter into a static method", () => {
    const { at, valueRefAtColumn, valueRefsAt } = resolveProject({
      [BUS_FILE]: BUS_SOURCE,
      "src/service.ts": `${IMPORT_STUB}export class Service {
  constructor(bus: number) { void bus; }
  static wire() { bus.on("x", () => {}); }
}
`,
    });

    expect(at("src/service.ts", "bus", 4)?.resolution_kind).toBe("imported");
    // Line 3 holds the declaration (column 14) and the body's
    // `void bus` use (column 34): pin the use.
    expect(valueRefsAt("src/service.ts", "bus", 3)).toHaveLength(2);
    expect(valueRefAtColumn("src/service.ts", "bus", 3, 34)?.target_kind).toBe(
      "param",
    );
  });

  it("treats a static method keyed `constructor` as a static method", () => {
    const source = `${IMPORT_STUB}export class Service {
  static constructor(bus: number) { void bus; }
  static wire() { bus.on("x", () => {}); }
  read() { bus.on("y", () => {}); }
}
`;
    const { at, valueRefAtColumn, valueRefsAt } = resolveProject({
      [BUS_FILE]: BUS_SOURCE,
      "src/service.ts": source,
    });

    // Its own parameter binds inside its body only. Line 3 holds the
    // declaration (column 21) and the body's `void bus` use (column 41):
    // pin the use so the declaration span cannot satisfy this assertion.
    expect(valueRefsAt("src/service.ts", "bus", 3)).toHaveLength(2);
    const staticUse = valueRefAtColumn("src/service.ts", "bus", 3, 41);
    expect(staticUse?.column_start).toBe(41);
    expect(staticUse?.target_kind).toBe("param");
    for (const line of [4, 5]) {
      expect(at("src/service.ts", "bus", line)?.resolution_kind).toBe(
        "imported",
      );
      expect(at("src/service.ts", "bus", line)?.target_file).toBe(BUS_FILE);
    }

    const data = extractFileData(
      "/proj/src/service.ts",
      source,
      "src/service.ts",
    );
    const param = data.symbols.find(
      (symbol) => symbol.kind === "param" && symbol.name === "bus",
    );
    const scope = data.scopes.find(
      (candidate) => candidate.local_id === param?.scope_local_id,
    );
    // `node.kind` is `method` for any static member, so a static method keyed
    // `constructor` pushes a plain method scope — not a constructor scope and
    // not the class scope.
    expect([scope?.kind, scope?.owner_symbol_name]).toEqual([
      "method",
      "constructor",
    ]);
    expect(
      data.scopes.find(
        (candidate) => candidate.local_id === scope?.parent_local_id,
      )?.kind,
    ).toBe("class");
    // `function_params` files it as a method owned by that method, so no row
    // claims a constructor the class does not have.
    expect(
      data.functionParams
        .filter((row) => row.name === "bus")
        .map((row) => [row.owner_kind, row.owner_name]),
    ).toEqual([["method", "constructor"]]);
    expect(
      data.functionParams.filter((row) => row.owner_kind === "constructor"),
    ).toEqual([]);
    // The member's own symbol is a method, not a constructor.
    expect(
      data.symbols.find((symbol) => symbol.name === "constructor")?.kind,
    ).toBe("method");
  });

  it("keeps overload parameters aligned with overloaded methods", () => {
    const source = `${IMPORT_STUB}export class Service {
  wire(bus: number): void;
  wire(bus: string): void;
  wire(bus: any) { bus.on("x", () => {}); }
  constructor(bus: number);
  constructor(bus: string);
  constructor(bus: any) { bus.on("y", () => {}); }
  read() { bus.on("z", () => {}); }
}
`;
    const { at, symbols, valueRefAtColumn, valueRefsAt } = resolveProject({
      [BUS_FILE]: BUS_SOURCE,
      "src/service.ts": source,
    });

    // Inside the implementation body the name binds that signature's own
    // parameter, not an earlier overload's. Line 8 holds the implementation
    // signature's own `bus` declaration (column 14) and the body's
    // `bus.on("y")` use (column 26): pin the use so the declaration span
    // cannot satisfy these assertions.
    const implementationParam = symbols.get("bus@8");
    expect(implementationParam?.kind).toBe("param");
    expect(valueRefsAt("src/service.ts", "bus", 8)).toHaveLength(2);
    const overloadUse = valueRefAtColumn("src/service.ts", "bus", 8, 26);
    expect(overloadUse?.column_start).toBe(26);
    expect(overloadUse?.target_kind).toBe("param");
    expect(overloadUse?.target_scope_local_id).toBe(
      implementationParam?.scope_local_id,
    );
    // The sibling method still sees the module import.
    expect(at("src/service.ts", "bus", 9)?.resolution_kind).toBe("imported");

    const data = extractFileData(
      "/proj/src/service.ts",
      source,
      "src/service.ts",
    );
    const paramNames = data.symbols
      .filter((symbol) => symbol.kind === "param")
      .map((symbol) => `${symbol.name}@${symbol.line_start}`);
    const paramRows = data.functionParams.map(
      (row) => `${row.owner_kind}:${row.owner_name}:${row.name}`,
    );
    // Decision (#395): one `param` symbol + one `function_params` row per
    // overload signature, for constructors exactly as for ordinary methods.
    // Each signature pushes its own method scope, so the rows are distinct.
    // Special-casing bodyless signatures is not "clean": ambient `.d.ts`
    // class members are bodyless too and keep their declared parameters.
    expect(paramNames).toEqual([
      "bus@3",
      "bus@4",
      "bus@5",
      "bus@6",
      "bus@7",
      "bus@8",
    ]);
    expect(paramRows).toEqual([
      "method:wire:bus",
      "method:wire:bus",
      "method:wire:bus",
      "constructor:Service:bus",
      "constructor:Service:bus",
      "constructor:Service:bus",
    ]);
    const scopes = data.symbols
      .filter((symbol) => symbol.kind === "param")
      .map((symbol) => {
        const scope = data.scopes.find(
          (candidate) => candidate.local_id === symbol.scope_local_id,
        );
        return `${scope?.kind}:${scope?.owner_symbol_name}`;
      });
    expect(scopes).toEqual([
      "method:wire",
      "method:wire",
      "method:wire",
      "method:constructor",
      "method:constructor",
      "method:constructor",
    ]);
    // One scope per signature: no two rows share a scope.
    expect(
      new Set(
        data.symbols
          .filter((symbol) => symbol.kind === "param")
          .map((symbol) => symbol.scope_local_id),
      ).size,
    ).toBe(6);
  });

  it("scopes a class expression's constructor parameters to the constructor", () => {
    const { at, valueRefAtColumn, valueRefsAt } = resolveProject({
      "src/expr.ts": `const x = 1;
const Service = class {
  constructor(x: number) { void x; }
  read() { return x; }
};
`,
    });

    // Line 3 holds the declaration (column 14) and the body's
    // `void x` use (column 32): pin the use.
    expect(valueRefsAt("src/expr.ts", "x", 3)).toHaveLength(2);
    expect(valueRefAtColumn("src/expr.ts", "x", 3, 32)?.target_kind).toBe(
      "param",
    );
    expect(at("src/expr.ts", "x", 4)?.target_kind).toBe("const");
    expect(at("src/expr.ts", "x", 4)?.target_scope_local_id).toBe(0);
  });

  it("files the parameter at the constructor's own method scope", () => {
    const data = extractFileData(
      "/proj/src/service.ts",
      `${IMPORT_STUB}export class Service {
  constructor(bus: number) { void bus; }
  wire() { bus.on("x", () => {}); }
}
const Service2 = class {
  constructor(bus: number) { void bus; }
};
`,
      "src/service.ts",
    );
    const scopeOf = (localId: number) =>
      data.scopes.find((scope) => scope.local_id === localId);
    const params = data.symbols.filter(
      (symbol) => symbol.kind === "param" && symbol.name === "bus",
    );

    expect(params).toHaveLength(2);
    const paramScopes = params.map((param) =>
      scopeOf(param.scope_local_id ?? 0),
    );
    expect(
      paramScopes.map((scope) => [scope?.kind, scope?.owner_symbol_name]),
    ).toEqual([
      ["method", "constructor"],
      ["method", "constructor"],
    ]);
    // The class declaration's constructor sits under the class scope…
    expect(scopeOf(paramScopes[0]?.parent_local_id ?? 0)?.kind).toBe("class");
    // …and the class expression's under a class scope of its own, without name.
    const own = scopeOf(paramScopes[1]?.parent_local_id ?? 0);
    expect([own?.kind, own?.owner_symbol_name, own?.parent_local_id]).toEqual([
      "class",
      null,
      0,
    ]);
    // `function_params` keeps the per-class owner it always had.
    expect(
      data.functionParams.find(
        (row) => row.owner_kind === "constructor" && row.name === "bus",
      )?.owner_name,
    ).toBe("Service");
  });

  it("does not attribute a nested class expression's constructor to the outer class", () => {
    const data = extractFileData(
      "/proj/src/outer.ts",
      `export class Outer {
  make() {
    return class {
      constructor(inner: number) { void inner; }
    };
  }
}
`,
      "src/outer.ts",
    );
    const row = data.functionParams.find(
      (param) => param.owner_kind === "constructor" && param.name === "inner",
    );
    expect(row).toBeDefined();
    expect(row?.owner_name).not.toBe("Outer");
  });

  it("does not attribute a field initializer's class expression constructor to the outer class", () => {
    const data = extractFileData(
      "/proj/src/outer.ts",
      `export class Outer {
  Inner = class {
    constructor(inner: number) { void inner; }
  };
  constructor(outer: number) { void outer; }
}
`,
      "src/outer.ts",
    );
    const owner = (name: string) =>
      data.functionParams.find(
        (param) => param.owner_kind === "constructor" && param.name === name,
      )?.owner_name;
    expect(owner("inner")).toBeDefined();
    expect(owner("inner")).not.toBe("Outer");
    // The outer class's own constructor keeps its class as owner.
    expect(owner("outer")).toBe("Outer");
  });
});

/* ------------------------------------------------------------------ *
 * Incremental equality: adding or removing a constructor parameter is a
 * pure scope edit, so a scoped run must land where a fresh full index does.
 * ------------------------------------------------------------------ */

let projectRoot: string;

function write(relPath: string, content: string): void {
  const absPath = join(projectRoot, relPath);
  mkdirSync(dirname(absPath), { recursive: true });
  writeFileSync(absPath, content);
}

async function indexProject(options: RunIndexOptions = { mode: "full" }) {
  const db = openDb();
  try {
    return await runCodemapIndex(db, { ...options, quiet: true });
  } finally {
    closeDb(db);
  }
}

function query<T>(sql: string, bindValues?: QueryBindValue[]): T[] {
  const payload = executeQuery({ sql, root: projectRoot, bindValues });
  if (!Array.isArray(payload)) {
    throw new Error(`query failed: ${JSON.stringify(payload)}`);
  }
  return payload as T[];
}

interface BindingSnapshotRow {
  file_path: string;
  name: string;
  reference_kind: string;
  line_start: number;
  resolution_kind: string;
  is_external: number;
  target_file: string | null;
  target_name: string | null;
  target_kind: string | null;
  target_line_start: number | null;
}

function snapshotBindings(): BindingSnapshotRow[] {
  return query<BindingSnapshotRow>(
    `SELECT r.file_path, r.name, r.kind AS reference_kind, r.line_start,
            b.resolution_kind, b.is_external,
            s.file_path AS target_file, s.name AS target_name,
            s.kind AS target_kind, s.line_start AS target_line_start
     FROM bindings b
     JOIN "references" r ON r.id = b.reference_id
     LEFT JOIN symbols s ON s.id = b.resolved_symbol_id
     WHERE r.file_path IN ('service.ts', 'bus.ts')
     ORDER BY r.file_path, r.line_start, r.column_start, r.name, r.kind`,
  );
}

const SERVICE_WITH_PARAM = `${IMPORT_STUB}export class Service {
  constructor(bus: number) { void bus; }
  wire(): void { bus.on("x", () => {}); }
}
`;

const SERVICE_WITHOUT_PARAM = `${IMPORT_STUB}export class Service {
  constructor() {}
  wire(): void { bus.on("x", () => {}); }
}
`;

async function indexFresh() {
  rmSync(join(projectRoot, ".codemap"), { recursive: true, force: true });
  await indexProject();
}

beforeEach(() => {
  projectRoot = realpathSync(mkdtempSync(join(tmpdir(), "ctor-param-")));
  writeFileSync(join(projectRoot, "package.json"), "{}");
  writeFileSync(join(projectRoot, ".gitignore"), ".codemap/\n");
  initCodemap(resolveCodemapConfig(projectRoot, {}));
  configureResolver(projectRoot, null);
  write("bus.ts", BUS_SOURCE);
});

afterEach(() => {
  rmSync(projectRoot, { recursive: true, force: true });
});

function commitFixture(): void {
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: projectRoot });
  git("init", "-q");
  git("add", ".");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.com",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "fixture",
  );
}

describe("#384 scoped runs match a fresh full index", () => {
  it.each([
    {
      label: "adding a constructor parameter (incremental)",
      before: SERVICE_WITHOUT_PARAM,
      after: SERVICE_WITH_PARAM,
      paramAfterEdit: true,
      options: { mode: "incremental" } satisfies RunIndexOptions,
    },
    {
      label: "adding a constructor parameter (--files)",
      before: SERVICE_WITHOUT_PARAM,
      after: SERVICE_WITH_PARAM,
      paramAfterEdit: true,
      options: {
        mode: "files",
        files: ["service.ts"],
      } satisfies RunIndexOptions,
    },
    {
      label: "removing a constructor parameter (incremental)",
      before: SERVICE_WITH_PARAM,
      after: SERVICE_WITHOUT_PARAM,
      paramAfterEdit: false,
      options: { mode: "incremental" } satisfies RunIndexOptions,
    },
    {
      label: "removing a constructor parameter (--files)",
      before: SERVICE_WITH_PARAM,
      after: SERVICE_WITHOUT_PARAM,
      paramAfterEdit: false,
      options: {
        mode: "files",
        files: ["service.ts"],
      } satisfies RunIndexOptions,
    },
  ])("$label", async ({ before, after, paramAfterEdit, options }) => {
    write("service.ts", before);
    if (options.mode === "incremental") commitFixture();
    await indexProject();

    write("service.ts", after);
    const scopedPass = await indexProject(options);
    // Prove the scoped pass processed the edit rather than skipping it.
    expect(scopedPass.indexed).toBeGreaterThan(0);
    expect(
      query<{ content_hash: string }>(
        "SELECT content_hash FROM files WHERE path = ?",
        ["service.ts"],
      ),
    ).toEqual([{ content_hash: hashContent(after) }]);
    const scoped = snapshotBindings();

    // The sibling method's `bus` is the import either way; the parameter only
    // ever binds inside the constructor body.
    expect(scoped).toContainEqual(
      expect.objectContaining({
        file_path: "service.ts",
        name: "bus",
        line_start: 4,
        resolution_kind: "imported",
        target_file: "bus.ts",
        target_kind: "const",
      }),
    );
    const constructorRef = scoped.filter(
      (row) =>
        row.file_path === "service.ts" &&
        row.name === "bus" &&
        row.line_start === 3,
    );
    if (paramAfterEdit) {
      // The declaration and the body use both take the parameter.
      expect(constructorRef.length).toBeGreaterThan(0);
      for (const row of constructorRef) {
        expect(row).toMatchObject({
          resolution_kind: "same-file",
          target_kind: "param",
          target_file: "service.ts",
        });
      }
    } else {
      expect(constructorRef).toEqual([]);
    }

    await indexFresh();
    expect(scoped).toEqual(snapshotBindings());
  });
});
