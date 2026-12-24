/**
 * #383 — namespace edge cases left after #276. Each case is a parser-backed
 * probe: a real `--full` index over a temporary project, then the rows the
 * index recorded. The product rule behind every expectation is that the index
 * records only facts the AST and the resolver can prove — a wrong target is
 * worse than an unresolved one.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";

installCodemapTestTeardown();

import { resolveCodemapConfig } from "../config";
import { closeDb, openDb } from "../db";
import { configureResolver } from "../resolver";
import { initCodemap } from "../runtime";
import { executeQuery } from "./query-engine";
import type { QueryBindValue } from "./query-engine";
import { _resetRecipesCacheForTests, getQueryRecipeSql } from "./query-recipes";
import { runCodemapIndex } from "./run-index";

let projectRoot: string;

function write(relPath: string, content: string): void {
  const absPath = join(projectRoot, relPath);
  mkdirSync(dirname(absPath), { recursive: true });
  writeFileSync(absPath, content);
}

/** Index a throwaway project once, `--full`, and leave the db readable. */
async function index(files: Record<string, string>): Promise<void> {
  for (const [path, source] of Object.entries(files)) write(path, source);
  const db = openDb();
  try {
    await runCodemapIndex(db, { mode: "full", quiet: true });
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

/** Resolved target of every `references` row named `name`. */
function bindings(name: string) {
  return query<{
    line_start: number;
    reference_kind: string;
    resolution_kind: string;
    target_kind: string | null;
    target_line_start: number | null;
  }>(
    `SELECT r.line_start, r.kind AS reference_kind, b.resolution_kind,
            s.kind AS target_kind, s.line_start AS target_line_start
     FROM bindings b
     JOIN "references" r ON r.id = b.reference_id
     LEFT JOIN symbols s ON s.id = b.resolved_symbol_id
     WHERE r.name = ?
     ORDER BY r.line_start, r.column_start`,
    [name],
  );
}

function heritage(childName: string) {
  return query<{
    base_simple_name: string;
    base_file_path: string | null;
    resolution_kind: string;
    target_name: string | null;
    target_kind: string | null;
    target_line_start: number | null;
  }>(
    `SELECT h.base_simple_name, h.base_file_path, h.resolution_kind,
            s.name AS target_name, s.kind AS target_kind,
            s.line_start AS target_line_start
     FROM type_heritage h
     LEFT JOIN symbols s ON s.id = h.base_symbol_id
     WHERE h.child_name = ?
     ORDER BY h.relation, h.base_simple_name`,
    [childName],
  );
}

function symbolsNamed(name: string) {
  return query<{
    kind: string;
    line_start: number;
    is_exported: number;
    is_default_export: number;
  }>(
    `SELECT kind, line_start, is_exported, is_default_export
     FROM symbols WHERE name = ? ORDER BY line_start, id`,
    [name],
  );
}

beforeEach(() => {
  projectRoot = realpathSync(mkdtempSync(join(tmpdir(), "ns-edges-")));
  writeFileSync(join(projectRoot, "package.json"), "{}");
  initCodemap(resolveCodemapConfig(projectRoot, {}));
  configureResolver(projectRoot, null);
  _resetRecipesCacheForTests();
});

afterEach(() => {
  rmSync(projectRoot, { recursive: true, force: true });
  _resetRecipesCacheForTests();
});

describe("#383 type-only namespaces in value space", () => {
  it("does not bind a value use to a type-only namespace", async () => {
    await index({
      "src/ns.ts": `namespace Foo { export type A = string }
const Foo = 1;
export const value = Foo;
`,
    });
    expect(bindings("Foo").at(-1)).toEqual({
      line_start: 3,
      reference_kind: "value",
      resolution_kind: "same-file",
      target_kind: "const",
      target_line_start: 2,
    });
  });

  it("still binds an instantiated namespace", async () => {
    await index({
      "src/ns.ts": `namespace Foo { export const inner = 1; }
export const value = Foo;
`,
    });
    expect(bindings("Foo").at(-1)).toMatchObject({
      resolution_kind: "same-file",
      target_kind: "namespace",
      target_line_start: 1,
    });
  });

  it("does not treat a type-only namespace as a value at all", async () => {
    await index({
      "src/ns.ts": `namespace Foo { export type A = string }
export const value = Foo;
`,
    });
    expect(bindings("Foo").at(-1)).toMatchObject({
      resolution_kind: "unresolved",
      target_kind: null,
    });
  });

  it("follows a nested instantiated namespace", async () => {
    await index({
      "src/ns.ts": `namespace Foo { export namespace Inner { export const x = 1; } }
export const value = Foo;
`,
    });
    expect(bindings("Foo").at(-1)).toMatchObject({
      resolution_kind: "same-file",
      target_kind: "namespace",
    });
  });
});

describe("#383 default-exported declarations", () => {
  it.each([
    ["interface", `interface Base { a: string }\nexport default Base;\n`],
    ["type", `type Base = { a: string };\nexport default Base;\n`],
    ["enum", `enum Base { A }\nexport default Base;\n`],
  ])("flags a default-exported %s", async (kind, source) => {
    await index({ "src/base.ts": source });
    expect(symbolsNamed("Base")).toEqual([
      {
        kind,
        line_start: 1,
        is_exported: 1,
        is_default_export: 1,
      },
    ]);
  });

  it("flags every declaration of a merged interface + namespace default", async () => {
    await index({
      "src/base.ts": `interface N { a: string }
namespace N { export const b = 1; }
export default N;
`,
    });
    expect(symbolsNamed("N")).toEqual([
      {
        kind: "interface",
        line_start: 1,
        is_exported: 1,
        is_default_export: 1,
      },
      {
        kind: "namespace",
        line_start: 2,
        is_exported: 1,
        is_default_export: 1,
      },
    ]);
  });

  it("resolves a default-imported interface base", async () => {
    await index({
      "src/base.ts": `interface IBase { a: string }
export default IBase;
`,
      "src/kid.ts": `import IBase from "./base";
export interface Kid extends IBase { x: string }
`,
    });
    expect(heritage("Kid")).toEqual([
      {
        base_simple_name: "IBase",
        base_file_path: "src/base.ts",
        resolution_kind: "imported",
        target_name: "IBase",
        target_kind: "interface",
        target_line_start: 1,
      },
    ]);
  });

  it("keeps a merged interface + namespace default heritage on the interface", async () => {
    await index({
      "src/base.ts": `interface N { a: string }
namespace N { export const b = 1; }
export default N;
`,
      "src/kid.ts": `import D from "./base";
export interface Kid extends D { x: string }
`,
    });
    expect(heritage("Kid")).toEqual([
      {
        base_simple_name: "D",
        base_file_path: "src/base.ts",
        resolution_kind: "imported",
        target_name: "N",
        target_kind: "interface",
        target_line_start: 1,
      },
    ]);
  });
});

describe("#383 quoted-module defaults in the file's default map", () => {
  it("does not bind an anonymous default to a declare-module member", async () => {
    await index({
      "src/base.ts": `declare module "factory" {
  export default class Fake {}
}
export default class {}
`,
      "src/kid.ts": `import D from "./base";
export interface Kid extends D { x: string }
`,
    });
    // The file's own default is anonymous, so it has no symbol to bind. The
    // quoted module's default is a different declaration space: binding it here
    // would record a wrong base.
    expect(heritage("Kid")).toEqual([
      {
        base_simple_name: "D",
        base_file_path: "src/base.ts",
        resolution_kind: "imported",
        target_name: null,
        target_kind: null,
        target_line_start: null,
      },
    ]);
  });

  it("still binds a named module-scope default", async () => {
    await index({
      "src/base.ts": `declare module "factory" {
  export default class Fake {}
}
class Real {}
export default Real;
`,
      "src/kid.ts": `import D from "./base";
export interface Kid extends D { x: string }
`,
    });
    expect(heritage("Kid")).toEqual([
      {
        base_simple_name: "D",
        base_file_path: "src/base.ts",
        resolution_kind: "imported",
        target_name: "Real",
        target_kind: "class",
        target_line_start: 4,
      },
    ]);
  });
});

describe("#383 type-ancestors joins heritage by child scope", () => {
  const HIERARCHY = `namespace Left {
  export class Root {}
  export class Child extends Root {}
}

namespace Right {
  export class Other {}
  export class Child extends Other {}
}
`;

  function ancestors(name: string) {
    const sql = getQueryRecipeSql("type-ancestors");
    if (!sql) throw new Error("type-ancestors recipe SQL missing");
    return query<{ ancestor_name: string; ancestor_file_path: string }>(sql, [
      name,
      null,
      null,
      null,
    ]);
  }

  it("does not merge the ancestors of same-named children in two namespaces", async () => {
    await index({ "src/hierarchy.ts": HIERARCHY });
    expect(
      ancestors("Child").map((row) => [
        row.ancestor_name,
        row.ancestor_file_path,
      ]),
    ).toEqual([["Root", "src/hierarchy.ts"]]);
  });
});

describe("#383 merged-declaration namespace receivers", () => {
  function calls(calleeName: string) {
    return query<{
      callee_resolution_kind: string;
      target_kind: string | null;
      target_name: string | null;
    }>(
      `SELECT c.callee_resolution_kind, s.kind AS target_kind, s.name AS target_name
       FROM calls c LEFT JOIN symbols s ON s.id = c.callee_symbol_id
       WHERE c.callee_name = ?`,
      [calleeName],
    );
  }

  it("resolves a call through a class + namespace merge", async () => {
    await index({
      "src/foo.ts": `class Foo { static bar() {} }
namespace Foo { export function baz() {} }
export const x = Foo.baz();
`,
    });
    expect(calls("Foo.baz")).toEqual([
      {
        callee_resolution_kind: "same-file",
        target_kind: "function",
        target_name: "baz",
      },
    ]);
  });

  it("resolves a call through an enum + namespace merge", async () => {
    await index({
      "src/color.ts": `enum Color { Red }
namespace Color { export function parse() {} }
export const c = Color.parse();
`,
    });
    expect(calls("Color.parse")).toEqual([
      {
        callee_resolution_kind: "same-file",
        target_kind: "function",
        target_name: "parse",
      },
    ]);
  });

  it("resolves the merge on an imported receiver", async () => {
    await index({
      "src/foo.ts": `export interface Foo { a: string }
export namespace Foo { export function baz() {} }
`,
      "src/use.ts": `import { Foo } from "./foo";
export const x = Foo.baz();
`,
    });
    expect(calls("Foo.baz")).toEqual([
      {
        callee_resolution_kind: "imported",
        target_kind: "function",
        target_name: "baz",
      },
    ]);
  });

  it("resolves the merge on an aliased import", async () => {
    await index({
      "src/foo.ts": `export class Foo { static bar() {} }
export namespace Foo { export function baz() {} }
`,
      "src/use.ts": `import { Foo as F } from "./foo";
export const x = F.baz();
`,
    });
    expect(calls("F.baz")).toEqual([
      {
        callee_resolution_kind: "imported",
        target_kind: "function",
        target_name: "baz",
      },
    ]);
  });

  it("resolves the merge whatever the declaration order", async () => {
    await index({
      "src/color.ts": `namespace Color { export function parse() {} }
enum Color { Red }
export const c = Color.parse();
`,
    });
    expect(calls("Color.parse")).toEqual([
      {
        callee_resolution_kind: "same-file",
        target_kind: "function",
        target_name: "parse",
      },
    ]);
  });
});
