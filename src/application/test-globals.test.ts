import { describe, expect, it } from "bun:test";

import {
  closeDb,
  createIndexes,
  createTables,
  insertExports,
  insertFile,
  insertSymbols,
} from "../db";
import type { SymbolRow } from "../db";
import { openCodemapDatabase } from "../sqlite-db";
import { createTestGlobalCheck } from "./test-globals";

function file(path: string) {
  return {
    path,
    content_hash: `h-${path}`,
    size: 1,
    line_count: 1,
    language: "ts" as const,
    last_modified: 0,
    indexed_at: 0,
  };
}

function declaredVar(filePath: string, name: string): SymbolRow {
  return {
    file_path: filePath,
    name,
    kind: "var",
    line_start: 1,
    line_end: 1,
    signature: `var ${name}: unknown`,
    is_exported: 0,
    is_default_export: 0,
    members: null,
    doc_comment: null,
    value: null,
    parent_name: null,
    visibility: null,
  };
}

describe("createTestGlobalCheck", () => {
  it("treats a module-level var of a test global's name as the project's own", () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createTables(db);
      createIndexes(db);
      insertFile(db, file("src/a.test.ts"));
      insertFile(db, file("src/globals.ts"));
      insertSymbols(db, [declaredVar("src/globals.ts", "describe")]);
      insertExports(db, [
        {
          file_path: "src/globals.ts",
          name: "help",
          kind: "function",
          is_default: 0,
          re_export_source: null,
          line_start: 2,
          line_end: 2,
          column_start: 0,
          column_end: 0,
          is_re_export: 0,
        },
      ]);
      const isTestGlobal = createTestGlobalCheck(db);
      expect(isTestGlobal("src/a.test.ts", "describe")).toBe(false);
    } finally {
      closeDb(db);
    }
  });

  it("treats the name as the framework's when nothing declares it", () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createTables(db);
      createIndexes(db);
      insertFile(db, file("src/a.test.ts"));
      const isTestGlobal = createTestGlobalCheck(db);
      expect(isTestGlobal("src/a.test.ts", "describe")).toBe(true);
      expect(isTestGlobal("src/other.ts", "describe")).toBe(false);
    } finally {
      closeDb(db);
    }
  });
});
