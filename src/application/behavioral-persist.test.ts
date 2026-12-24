/**
 * Decorator rows point at the declaration they decorate. The line alone cannot
 * identify the target — a one-line namespace body puts the namespace and the
 * class on the same line — so the match runs on the recorded name and kind
 * (#383).
 */

import { describe, expect, it } from "bun:test";

import { createTables, insertFile, insertSymbols } from "../db";
import { extractFileData } from "../parser";
import { openCodemapDatabase } from "../sqlite-db";
import { insertDecorators } from "./behavioral-persist";

function decoratedTargetName(source: string, relPath = "src/dec.ts") {
  const db = openCodemapDatabase(":memory:");
  try {
    createTables(db);
    insertFile(db, {
      path: relPath,
      content_hash: "h",
      size: source.length,
      line_count: source.split("\n").length,
      language: "ts",
      last_modified: 0,
      indexed_at: 0,
    });
    const data = extractFileData(`/proj/${relPath}`, source, relPath);
    insertSymbols(db, data.symbols);
    insertDecorators(db, relPath, data.decorators);
    return db
      .query<{ name: string | null }>(
        `SELECT s.name
         FROM decorators d JOIN symbols s ON s.id = d.target_symbol_id
         ORDER BY d.id`,
      )
      .all()
      .map((row) => row.name);
  } finally {
    db.close();
  }
}

describe("insertDecorators", () => {
  it("targets the decorated class inside a one-line namespace", () => {
    expect(
      decoratedTargetName(`function dec(_value: unknown) {}
namespace N { @dec export class C {} }
`),
    ).toEqual(["C"]);
  });

  it("targets the decorated class, not the namespace, in a multi-line body", () => {
    expect(
      decoratedTargetName(`function dec(_value: unknown) {}
namespace N {
  @dec
  export class C {}
}
`),
    ).toEqual(["C"]);
  });

  it("targets the decorated member of a class on one line", () => {
    expect(
      decoratedTargetName(`function dec(_value: unknown) {}
class C { @dec m() {} }
`),
    ).toEqual(["m"]);
  });

  it("targets the decorated class at module scope", () => {
    expect(
      decoratedTargetName(`function dec(_value: unknown) {}
@dec
export class C {}
`),
    ).toEqual(["C"]);
  });
});
