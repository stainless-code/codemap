import { describe, expect, it } from "bun:test";

import { createTables, insertFile, insertSymbols } from "../db";
import { extractFileData } from "../parser";
import { openCodemapDatabase } from "../sqlite-db";
import { insertDecorators } from "./behavioral-persist";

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

function symbolId(db: ReturnType<typeof openCodemapDatabase>, name: string) {
  return db
    .query<{ id: number }>(
      "SELECT id FROM symbols WHERE file_path = ? AND name = ? ORDER BY id ASC LIMIT 1",
    )
    .get(REL_PATH, name)?.id;
}

describe("insertDecorators target resolution", () => {
  it("targets the class, not the namespace, when both share one line", () => {
    const src = `function dec(_t: unknown) {}
namespace N { @dec export class C {} }
`;
    const { db, data } = indexSource(src);
    const decRow = db
      .query<{ target_symbol_id: number | null }>(
        "SELECT target_symbol_id FROM decorators WHERE file_path = ? AND name = 'dec'",
      )
      .get(REL_PATH);
    expect(decRow?.target_symbol_id).toBe(symbolId(db, "C"));
    expect(decRow?.target_symbol_id).not.toBe(symbolId(db, "N"));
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
    const ids = db
      .query<{ id: number; kind: string }>(
        "SELECT id, kind FROM symbols WHERE file_path = ? AND name = 'C'",
      )
      .all(REL_PATH);
    const decRow = db
      .query<{ target_symbol_id: number | null }>(
        "SELECT target_symbol_id FROM decorators WHERE file_path = ? AND name = 'dec'",
      )
      .get(REL_PATH);
    expect(decRow?.target_symbol_id).toBe(
      ids.find((r) => r.kind === "class")?.id,
    );
    db.close();
  });

  it("keeps targeting its class for a multi-line class decorator", () => {
    const src = `function dec(_t: unknown) {}
@dec
export class C {}
`;
    const { db } = indexSource(src);
    const decRow = db
      .query<{ target_symbol_id: number | null }>(
        "SELECT target_symbol_id FROM decorators WHERE file_path = ? AND name = 'dec'",
      )
      .get(REL_PATH);
    expect(decRow?.target_symbol_id).toBe(symbolId(db, "C"));
    db.close();
  });
});
