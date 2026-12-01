import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";

installCodemapTestTeardown();

import { resolveCodemapConfig } from "../config";
import { closeDb, createTables, openDb } from "../db";
import { initCodemap } from "../runtime";
import { cssImportRowsFor, printQueryResult } from "./index-engine";
import { executeQuery } from "./query-engine";

let benchDir: string;

beforeEach(() => {
  benchDir = mkdtempSync(join(tmpdir(), "index-engine-query-"));
  mkdirSync(join(benchDir, "src"), { recursive: true });
  writeFileSync(join(benchDir, "src", "a.ts"), "export const A = 1;\n");
  initCodemap(resolveCodemapConfig(benchDir, undefined));
  const db = openDb();
  try {
    createTables(db);
    db.run(
      "INSERT INTO files (path, content_hash, size, line_count, language, last_modified, indexed_at) VALUES ('src/a.ts', 'h1', 10, 1, 'typescript', 1, 1), ('src/b.ts', 'h2', 10, 1, 'typescript', 1, 1), ('docs/c.md', 'h3', 5, 1, 'markdown', 1, 1)",
    );
  } finally {
    closeDb(db);
  }
});

afterEach(() => {
  rmSync(benchDir, { recursive: true, force: true });
});

describe("printQueryResult", () => {
  it("rejects DML — read-only enforcement via PRAGMA query_only", () => {
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      const code = printQueryResult(
        "DELETE FROM files WHERE language='markdown'",
        { json: true },
      );
      expect(code).toBe(1);
      expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({
        error: expect.any(String),
      });

      const after = executeQuery({
        sql: "SELECT COUNT(*) AS n FROM files WHERE language='markdown'",
        root: benchDir,
      });
      expect(after).toEqual([{ n: 1 }]);
    } finally {
      log.mockRestore();
    }
  });

  it("rejects DDL — DROP TABLE blocked by query_only", () => {
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      const code = printQueryResult("DROP TABLE files", { json: true });
      expect(code).toBe(1);
      expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({
        error: expect.any(String),
      });

      const after = executeQuery({
        sql: "SELECT COUNT(*) AS n FROM files",
        root: benchDir,
      });
      expect(after).toEqual([{ n: 3 }]);
    } finally {
      log.mockRestore();
    }
  });

  it("creates import rows from legacy cssImportSources at the default line", () => {
    expect(
      cssImportRowsFor("styles.css", { cssImportSources: ["./base.css"] }),
    ).toEqual([
      {
        file_path: "styles.css",
        source: "./base.css",
        resolved_path: null,
        specifiers: "[]",
        is_type_only: 0,
        line_number: 1,
      },
    ]);
  });

  it("prefers lined cssImports rows over legacy sources", () => {
    expect(
      cssImportRowsFor("styles.css", {
        cssImports: [
          { source: "./a.css", line_number: 3 },
          { source: "./b.css", line_number: 5 },
        ],
        cssImportSources: ["./a.css", "./b.css"],
      }),
    ).toEqual([
      {
        file_path: "styles.css",
        source: "./a.css",
        resolved_path: null,
        specifiers: "[]",
        is_type_only: 0,
        line_number: 3,
      },
      {
        file_path: "styles.css",
        source: "./b.css",
        resolved_path: null,
        specifiers: "[]",
        is_type_only: 0,
        line_number: 5,
      },
    ]);
  });

  it("returns no rows when neither field is present", () => {
    expect(cssImportRowsFor("styles.css", {})).toEqual([]);
  });

  it("returns SELECT rows on success", () => {
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      const code = printQueryResult("SELECT path FROM files ORDER BY path", {
        json: true,
      });
      expect(code).toBe(0);
      expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toEqual([
        { path: "docs/c.md" },
        { path: "src/a.ts" },
        { path: "src/b.ts" },
      ]);
    } finally {
      log.mockRestore();
    }
  });
});
