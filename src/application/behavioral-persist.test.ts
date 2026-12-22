import { describe, expect, it } from "bun:test";

import { createTables, insertFile, insertSymbols, maxSymbolId } from "../db";
import type { CodemapDatabase } from "../db";
import type { ParsedDecorator } from "../extractors/behavioral";
import { extractFileData } from "../parser";
import { openCodemapDatabase } from "../sqlite-db";
import { insertDecorators, insertJsdocTags } from "./behavioral-persist";

const REL_PATH = "x.ts";

function indexSource(src: string) {
  const db = openCodemapDatabase(":memory:");
  createTables(db);
  insertFile(db, {
    path: REL_PATH,
    content_hash: "h",
    size: src.length,
    line_count: src.split("\n").length,
    language: "ts",
    last_modified: 0,
    indexed_at: 0,
  });
  const data = extractFileData(`/proj/${REL_PATH}`, src, REL_PATH);
  insertSymbols(db, data.symbols);
  insertDecorators(db, REL_PATH, data.decorators);
  return { db, data };
}

function symbolRow(
  db: ReturnType<typeof openCodemapDatabase>,
  name: string,
  kind?: string,
) {
  const row = kind
    ? db
        .query<{ id: number; kind: string; line_start: number }>(
          "SELECT id, kind, line_start FROM symbols WHERE file_path = ? AND name = ? AND kind = ? ORDER BY id ASC LIMIT 1",
        )
        .get(REL_PATH, name, kind)
    : db
        .query<{ id: number; kind: string; line_start: number }>(
          "SELECT id, kind, line_start FROM symbols WHERE file_path = ? AND name = ? ORDER BY id ASC LIMIT 1",
        )
        .get(REL_PATH, name);
  expect(row).not.toBeNull();
  expect(row).toBeDefined();
  return row!;
}

function decoratorRow(
  db: ReturnType<typeof openCodemapDatabase>,
  name = "dec",
) {
  const row = db
    .query<{ target_symbol_id: number | null }>(
      "SELECT target_symbol_id FROM decorators WHERE file_path = ? AND name = ?",
    )
    .get(REL_PATH, name);
  expect(row).not.toBeNull();
  expect(row).toBeDefined();
  return row!;
}

describe("insertDecorators target resolution", () => {
  it("targets the class, not the namespace, when both share one line", () => {
    const src = `function dec(_t: unknown) {}
namespace N { @dec export class C {} }
`;
    const { db, data } = indexSource(src);
    const decRow = decoratorRow(db);
    const classC = symbolRow(db, "C", "class");
    const namespaceN = symbolRow(db, "N", "namespace");
    expect(decRow.target_symbol_id).toBe(classC.id);
    expect(decRow.target_symbol_id).not.toBe(namespaceN.id);
    expect(
      data.symbols.find((s) => s.name === "N" && s.kind === "namespace"),
    ).toBeDefined();
    expect(
      data.symbols.find((s) => s.name === "C" && s.kind === "class"),
    ).toBeDefined();
    db.close();
  });

  it("targets the class when a merged namespace of the same name shares its line", () => {
    const src = `function dec(_t: unknown) {}
namespace C { @dec export class C {} }
`;
    const { db } = indexSource(src);
    const classC = symbolRow(db, "C", "class");
    const namespaceC = symbolRow(db, "C", "namespace");
    const decRow = decoratorRow(db);
    expect(decRow.target_symbol_id).toBe(classC.id);
    expect(decRow.target_symbol_id).not.toBe(namespaceC.id);
    db.close();
  });

  it("targets the unexported class in a merged namespace of the same name", () => {
    const src = `function dec(_t: unknown) {}
namespace C { @dec class C {} }
`;
    const { db } = indexSource(src);
    const classC = symbolRow(db, "C", "class");
    const namespaceC = symbolRow(db, "C", "namespace");
    const decRow = decoratorRow(db);
    expect(decRow.target_symbol_id).toBe(classC.id);
    expect(decRow.target_symbol_id).not.toBe(namespaceC.id);
    db.close();
  });

  it("keeps targeting its class for a multi-line class decorator", () => {
    const src = `function dec(_t: unknown) {}
@dec
export class C {}
`;
    const { db } = indexSource(src);
    const decRow = decoratorRow(db);
    expect(decRow.target_symbol_id).toBe(symbolRow(db, "C", "class").id);
    db.close();
  });

  it("targets the unexported class of a multi-line decorator", () => {
    const src = `function dec(_t: unknown) {}
@dec
class C {}
`;
    const { db, data } = indexSource(src);
    const classC = symbolRow(db, "C", "class");
    const dec = data.decorators.find((d) => d.name === "dec");
    expect(dec).toBeDefined();
    expect(dec!.target_line_start).toBe(classC.line_start);
    const decRow = decoratorRow(db);
    expect(decRow.target_symbol_id).toBe(classC.id);
    db.close();
  });

  it("resolves each probe decorator to its own symbol", () => {
    const src = `function dec(..._a: unknown[]) {}
@dec
class A {}
class B {
  @dec
  method(x: number) {}
  @dec
  get g() { return 1 } set g(v) {}
}
`;
    const { db, data } = indexSource(src);
    const kinds: Record<string, string> = {
      class: "class",
      method: "method",
      accessor: "getter",
    };
    expect(data.decorators).toHaveLength(3);
    for (const d of data.decorators) {
      const sym = data.symbols.find(
        (s) => s.name === d.target_name && s.kind === kinds[d.target_kind],
      );
      expect(sym).toBeDefined();
      expect(d.target_line_start).toBe(sym!.line_start);
    }
    const rows = db
      .query<{ target_symbol_id: number | null; line: number }>(
        "SELECT target_symbol_id, line FROM decorators WHERE file_path = ? ORDER BY line ASC",
      )
      .all(REL_PATH);
    expect(rows).toHaveLength(3);
    expect(rows[0]!.target_symbol_id).toBe(symbolRow(db, "A", "class").id);
    expect(rows[1]!.target_symbol_id).toBe(
      symbolRow(db, "method", "method").id,
    );
    expect(rows[2]!.target_symbol_id).toBe(symbolRow(db, "g", "getter").id);
    db.close();
  });

  it("targets the method of a multi-line decorator", () => {
    const src = `function dec(_t: unknown) {}
class B {
  @dec
  m(x: number) {}
}
`;
    const { db, data } = indexSource(src);
    const methodM = symbolRow(db, "m", "method");
    const dec = data.decorators.find((d) => d.name === "dec");
    expect(dec).toBeDefined();
    expect(dec!.target_line_start).toBe(methodM.line_start);
    const decRow = decoratorRow(db);
    expect(decRow.target_symbol_id).toBe(methodM.id);
    db.close();
  });

  it("targets the property of a multi-line decorator", () => {
    const src = `function dec(_t: unknown) {}
class B {
  @dec
  x = 1;
}
`;
    const { db, data } = indexSource(src);
    const propertyX = symbolRow(db, "x", "property");
    const dec = data.decorators.find((d) => d.name === "dec");
    expect(dec).toBeDefined();
    expect(dec!.target_line_start).toBe(propertyX.line_start);
    const decRow = decoratorRow(db);
    expect(decRow.target_symbol_id).toBe(propertyX.id);
    db.close();
  });

  it("targets the getter a multi-line decorator sits on", () => {
    const src = `function dec(_t: unknown) {}
class B {
  @dec
  get g() { return 1 }
}
`;
    const { db, data } = indexSource(src);
    const getterG = symbolRow(db, "g", "getter");
    const dec = data.decorators.find((d) => d.name === "dec");
    expect(dec).toBeDefined();
    expect(dec!.target_line_start).toBe(getterG.line_start);
    const decRow = decoratorRow(db);
    expect(decRow.target_symbol_id).toBe(getterG.id);
    db.close();
  });

  it("targets the setter a multi-line decorator sits on, not the getter", () => {
    const src = `function dec(_t: unknown) {}
class B {
  get g() { return 1 }
  @dec
  set g(v) {}
}
`;
    const { db, data } = indexSource(src);
    const setterG = symbolRow(db, "g", "setter");
    const getterG = symbolRow(db, "g", "getter");
    const dec = data.decorators.find((d) => d.name === "dec");
    expect(dec).toBeDefined();
    expect(dec!.target_line_start).toBe(setterG.line_start);
    const decRow = decoratorRow(db);
    expect(decRow.target_symbol_id).toBe(setterG.id);
    expect(decRow.target_symbol_id).not.toBe(getterG.id);
    db.close();
  });

  it("leaves a computed member unresolved without naming a sibling", () => {
    const src = `function dec(..._a: unknown[]) {}
class B { @dec [Symbol("g")]() {} }
`;
    const { db, data } = indexSource(src);
    const classB = symbolRow(db, "B", "class");
    const dec = data.decorators.find((d) => d.name === "dec");
    expect(dec).toBeDefined();
    expect(dec!.target_name).toBeNull();
    const decRow = decoratorRow(db);
    expect(decRow.target_symbol_id).toBeNull();
    expect(decRow.target_symbol_id).not.toBe(classB.id);
    db.close();
  });

  it("does not fall back to a sibling when a computed method shares its line", () => {
    const src = `function dec(..._a: unknown[]) {}
class B { @dec ["a" + "b"]() {} other() {} }
`;
    const { db, data } = indexSource(src);
    const other = symbolRow(db, "other", "method");
    const dec = data.decorators.find((d) => d.name === "dec");
    expect(dec).toBeDefined();
    expect(dec!.target_name).toBeNull();
    const decRow = decoratorRow(db);
    expect(decRow.target_symbol_id).toBeNull();
    expect(decRow.target_symbol_id).not.toBe(other.id);
    db.close();
  });

  it("resolves by line and kind when target_name is absent", () => {
    const src = `function dec(_t: unknown) {}
class B { m() {} }
`;
    const { db, data } = indexSource(src);
    const methodM = symbolRow(db, "m", "method");
    expect(data.decorators).toHaveLength(0);
    const rows: ParsedDecorator[] = [
      {
        file_path: REL_PATH,
        target_kind: "method",
        target_line_start: 2,
        name: "dec",
        line: 1,
        column_start: 0,
        args_text: null,
      },
    ];
    insertDecorators(db, REL_PATH, rows);
    const decRow = decoratorRow(db);
    expect(decRow.target_symbol_id).toBe(methodM.id);
    db.close();
  });
});

describe("symbol lookups during a full rebuild", () => {
  /** Records the lookup SQL so its query plan can be checked. */
  function recordLookups(db: CodemapDatabase): string[] {
    const seen: string[] = [];
    const query = db.query.bind(db);
    db.query = ((sql: string) => {
      if (sql.includes("FROM symbols")) seen.push(sql);
      return query(sql);
    }) as typeof db.query;
    return seen;
  }

  it("reads only the file's own symbols while no index exists", () => {
    const { db } = indexSource("class Other { @dec m() {} }");
    const src = `/** @deprecated old */\nexport function f() {}\nclass C { @dec m() {} }`;
    const path = "y.ts";
    insertFile(db, {
      path,
      content_hash: "h2",
      size: src.length,
      line_count: 3,
      language: "ts",
      last_modified: 0,
      indexed_at: 0,
    });
    const data = extractFileData(`/proj/${path}`, src, path);
    const lookups = recordLookups(db);
    const floor = maxSymbolId(db);
    expect(floor).toBeGreaterThan(0);
    insertSymbols(db, data.symbols);
    const legacy = data.decorators.map((d) => ({
      ...d,
      target_name: undefined,
    }));
    insertDecorators(db, path, data.decorators, floor);
    insertDecorators(db, path, legacy as unknown as ParsedDecorator[], floor);
    insertJsdocTags(db, path, data.jsdocTags, floor);

    expect(new Set(lookups).size).toBe(4);
    for (const sql of new Set(lookups)) {
      const plan = db
        .query<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`)
        .all(...Array(sql.split("?").length - 1).fill(0));
      expect(plan.map((row) => row.detail).join("; ")).toBe(
        sql.includes("MAX(id)")
          ? "SEARCH symbols"
          : "SEARCH symbols USING INTEGER PRIMARY KEY (rowid>?)",
      );
    }
    expect(
      db
        .query(
          `SELECT s.name, s.file_path FROM decorators d
           JOIN symbols s ON s.id = d.target_symbol_id
           WHERE d.file_path = 'y.ts'
           UNION ALL
           SELECT s.name, s.file_path FROM jsdoc_tags t
           JOIN symbols s ON s.id = t.symbol_id`,
        )
        .all(),
    ).toEqual([
      { name: "m", file_path: path },
      { name: "m", file_path: path },
      { name: "f", file_path: path },
    ]);
  });
});
