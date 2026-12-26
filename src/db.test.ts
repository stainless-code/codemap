import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { resolveCodemapConfig } from "./config";
import {
  closeDb,
  clearFileData,
  countParseErrorFiles,
  createIndexes,
  createSchema,
  createTables,
  deleteFileData,
  deleteQueryBaseline,
  dropAll,
  fillIngestedChurnGaps,
  getMeta,
  getAllFileHashes,
  getEphemeralDatabase,
  getQueryBaseline,
  insertCssKeyframes,
  insertFile,
  insertSourceFts,
  insertSymbols,
  insertTestSuites,
  isEphemeralIndexBuilt,
  listQueryBaselines,
  markEphemeralIndexBuilt,
  openReadonlyDb,
  replaceFileChurn,
  replaceIngestedFileChurn,
  replaceSymbols,
  pruneFileChurnOrphans,
  SCHEMA_VERSION,
  schemaNeedsRebuild,
  setMeta,
  upsertQueryBaseline,
  upsertSourceFts,
} from "./db";
import type { CodemapDatabase, SymbolRow, TestSuiteRow } from "./db";
import { REMOVED_TABLE_HINTS } from "./renames";
import { initCodemap } from "./runtime";
import { openCodemapDatabase } from "./sqlite-db";
import { installCodemapTestTeardown } from "./test-helpers/runtime-reset";

installCodemapTestTeardown();

describe("createTables() DDL — Node split-on-`;` invariant", () => {
  it("contains no comment-only fragments after split-on-`;`", () => {
    const src = readFileSync(join(import.meta.dir, "db.ts"), "utf-8");
    const match = src.match(/createTables[^`]*`([\s\S]+?)`/);
    expect(match).not.toBeNull();
    const sql = match![1]!;
    const fragments = sql
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean);
    const offenders = fragments.filter((f) => {
      const stripped = f
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith("--"))
        .join(" ");
      return stripped === "";
    });
    expect(offenders).toEqual([]);
  });
});

describe("SQLite layer (in-memory)", () => {
  it("creates schema and round-trips meta", () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createTables(db);
      setMeta(db, "schema_version", String(SCHEMA_VERSION));
      expect(getMeta(db, "schema_version")).toBe(String(SCHEMA_VERSION));
      expect(getMeta(db, "missing")).toBeUndefined();
    } finally {
      closeDb(db);
    }
  });

  it("repairs earlier v41 indexes missing the config rule-pack tables in place", () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      db.run("DROP TABLE banned_import_rules");
      db.run("DROP TABLE banned_call_rules");

      expect(schemaNeedsRebuild(db)).toBe(false);
      createSchema(db);
      expect(
        db
          .query<{ name: string }>(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('banned_import_rules', 'banned_call_rules') ORDER BY name",
          )
          .all(),
      ).toEqual([
        { name: "banned_call_rules" },
        { name: "banned_import_rules" },
      ]);
    } finally {
      closeDb(db);
    }
  });

  it("getAllFileHashes is empty on fresh DB", () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createTables(db);
      expect(getAllFileHashes(db).size).toBe(0);
    } finally {
      closeDb(db);
    }
  });

  it("deleteFileData removes matching source_fts rows", () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      insertFile(db, {
        path: "src/a.ts",
        content_hash: "abc",
        size: 1,
        line_count: 1,
        language: "ts",
        last_modified: 0,
        indexed_at: 0,
      });
      upsertSourceFts(db, "src/a.ts", "export const a = 1;");
      deleteFileData(db, "src/a.ts");
      expect(
        db
          .query("SELECT COUNT(*) AS n FROM files WHERE path = ?")
          .get("src/a.ts") as { n: number },
      ).toEqual({ n: 0 });
      expect(
        db
          .query("SELECT COUNT(*) AS n FROM source_fts WHERE file_path = ?")
          .get("src/a.ts") as { n: number },
      ).toEqual({ n: 0 });
    } finally {
      closeDb(db);
    }
  });

  it("has no index that another index or a primary key already starts with", () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createTables(db);
      createIndexes(db);
      const indexes = db
        .query<{ name: string; tbl_name: string; is_partial: number }>(
          `SELECT l.name, m.name AS tbl_name, l.partial AS is_partial
           FROM sqlite_schema m, pragma_index_list(m.name) l
           WHERE m.type = 'table'`,
        )
        .all()
        .map((index) => ({
          ...index,
          columns: db
            .query<{ name: string }>(
              "SELECT name FROM pragma_index_info(?) ORDER BY seqno",
            )
            .all(index.name)
            .map((column) => column.name),
        }));
      expect(indexes.length).toBeGreaterThan(50);
      const repeated = indexes.filter((index) =>
        indexes.some(
          (other) =>
            other !== index &&
            other.tbl_name === index.tbl_name &&
            other.is_partial === 0 &&
            index.columns.every((column, i) => other.columns[i] === column),
        ),
      );
      expect(repeated.map((index) => index.name)).toEqual([]);
    } finally {
      closeDb(db);
    }
  });

  it("createIndexes adds idx_symbols_name_covering", () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createTables(db);
      createIndexes(db);
      const row = db
        .query(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_symbols_name_covering'",
        )
        .get() as { name: string } | null;
      expect(row?.name).toBe("idx_symbols_name_covering");
    } finally {
      closeDb(db);
    }
  });

  it("symbols.visibility round-trips with index hit on WHERE visibility = ?", () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createTables(db);
      createIndexes(db);
      insertFile(db, {
        path: "x.ts",
        content_hash: "abc",
        size: 1,
        line_count: 1,
        language: "ts",
        last_modified: 0,
        indexed_at: 0,
      });
      insertSymbols(db, [
        {
          file_path: "x.ts",
          name: "publicFn",
          kind: "function",
          line_start: 1,
          line_end: 1,
          signature: "publicFn(): void",
          is_exported: 1,
          is_default_export: 0,
          members: null,
          doc_comment: "@public",
          value: null,
          parent_name: null,
          visibility: "public",
        },
        {
          file_path: "x.ts",
          name: "internalFn",
          kind: "function",
          line_start: 2,
          line_end: 2,
          signature: "internalFn(): void",
          is_exported: 1,
          is_default_export: 0,
          members: null,
          doc_comment: "@internal",
          value: null,
          parent_name: null,
          visibility: "internal",
        },
        {
          file_path: "x.ts",
          name: "plain",
          kind: "function",
          line_start: 3,
          line_end: 3,
          signature: "plain(): void",
          is_exported: 1,
          is_default_export: 0,
          members: null,
          doc_comment: null,
          value: null,
          parent_name: null,
          visibility: null,
        },
      ]);

      const rows = db
        .query("SELECT name, visibility FROM symbols ORDER BY name")
        .all() as Array<{ name: string; visibility: string | null }>;
      expect(rows).toEqual([
        { name: "internalFn", visibility: "internal" },
        { name: "plain", visibility: null },
        { name: "publicFn", visibility: "public" },
      ]);

      const tagged = db
        .query(
          "SELECT name FROM symbols WHERE visibility IS NOT NULL ORDER BY name",
        )
        .all() as Array<{ name: string }>;
      expect(tagged.map((r) => r.name)).toEqual(["internalFn", "publicFn"]);
    } finally {
      closeDb(db);
    }
  });

  it("symbols.cognitive_complexity round-trips via insertSymbols", () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createTables(db);
      insertFile(db, {
        path: "x.ts",
        content_hash: "abc",
        size: 1,
        line_count: 1,
        language: "ts",
        last_modified: 0,
        indexed_at: 0,
      });
      insertSymbols(db, [
        {
          file_path: "x.ts",
          name: "nested",
          kind: "function",
          line_start: 1,
          line_end: 10,
          signature: "nested(): void",
          is_exported: 1,
          is_default_export: 0,
          members: null,
          doc_comment: null,
          value: null,
          parent_name: null,
          visibility: null,
          complexity: 4,
          cognitive_complexity: 6,
        },
        {
          file_path: "x.ts",
          name: "plain",
          kind: "interface",
          line_start: 12,
          line_end: 12,
          signature: "interface plain",
          is_exported: 1,
          is_default_export: 0,
          members: null,
          doc_comment: null,
          value: null,
          parent_name: null,
          visibility: null,
        },
      ]);

      const rows = db
        .query("SELECT name, cognitive_complexity FROM symbols ORDER BY name")
        .all() as Array<{ name: string; cognitive_complexity: number | null }>;
      expect(rows).toEqual([
        { name: "nested", cognitive_complexity: 6 },
        { name: "plain", cognitive_complexity: null },
      ]);
    } finally {
      closeDb(db);
    }
  });

  it("query_baselines round-trips upsert / get / list / delete", () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createTables(db);
      expect(listQueryBaselines(db)).toEqual([]);
      expect(getQueryBaseline(db, "fan-out")).toBeUndefined();

      upsertQueryBaseline(db, {
        name: "fan-out",
        recipe_id: "fan-out",
        sql: "SELECT 1",
        rows_json: JSON.stringify([{ a: 1 }, { a: 2 }]),
        row_count: 2,
        git_ref: "abc1234",
        created_at: 1_700_000_000_000,
      });

      const got = getQueryBaseline(db, "fan-out");
      expect(got).toEqual({
        name: "fan-out",
        recipe_id: "fan-out",
        sql: "SELECT 1",
        rows_json: JSON.stringify([{ a: 1 }, { a: 2 }]),
        row_count: 2,
        git_ref: "abc1234",
        created_at: 1_700_000_000_000,
      });

      upsertQueryBaseline(db, {
        name: "fan-out",
        recipe_id: "fan-out",
        sql: "SELECT 1",
        rows_json: JSON.stringify([{ a: 1 }]),
        row_count: 1,
        git_ref: "def5678",
        created_at: 1_700_000_001_000,
      });
      expect(getQueryBaseline(db, "fan-out")?.row_count).toBe(1);
      expect(getQueryBaseline(db, "fan-out")?.git_ref).toBe("def5678");

      upsertQueryBaseline(db, {
        name: "pre-refactor",
        recipe_id: null,
        sql: "SELECT name FROM symbols",
        rows_json: "[]",
        row_count: 0,
        git_ref: null,
        created_at: 1_700_000_002_000,
      });

      const list = listQueryBaselines(db);
      expect(list.map((b) => b.name)).toEqual(["pre-refactor", "fan-out"]);
      expect(list[0]).not.toHaveProperty("rows_json");

      expect(deleteQueryBaseline(db, "pre-refactor")).toBe(true);
      expect(deleteQueryBaseline(db, "pre-refactor")).toBe(false);
      expect(listQueryBaselines(db).map((b) => b.name)).toEqual(["fan-out"]);
    } finally {
      closeDb(db);
    }
  });

  it("coverage table round-trips and survives dropAll()", () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createTables(db);
      createIndexes(db);

      for (const path of ["a.ts", "b.ts"]) {
        insertFile(db, {
          path,
          content_hash: `h-${path}`,
          size: 1,
          line_count: 1,
          language: "ts",
          last_modified: 0,
          indexed_at: 0,
        });
      }

      db.run(
        `INSERT INTO coverage (file_path, name, line_start, coverage_pct, hit_statements, total_statements)
         VALUES (?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?)`,
        [
          "a.ts",
          "fnA",
          1,
          100.0,
          3,
          3,
          "a.ts",
          "fnB",
          5,
          50.0,
          1,
          2,
          "b.ts",
          "fnC",
          1,
          null,
          0,
          0,
        ],
      );

      const rows = db
        .query(
          "SELECT file_path, name, coverage_pct FROM coverage ORDER BY file_path, line_start",
        )
        .all() as Array<{
        file_path: string;
        name: string;
        coverage_pct: number | null;
      }>;
      expect(rows).toEqual([
        { file_path: "a.ts", name: "fnA", coverage_pct: 100.0 },
        { file_path: "a.ts", name: "fnB", coverage_pct: 50.0 },
        { file_path: "b.ts", name: "fnC", coverage_pct: null },
      ]);

      dropAll(db);
      createTables(db);
      createIndexes(db);
      expect(
        (db.query("SELECT COUNT(*) AS n FROM coverage").get() as { n: number })
          .n,
      ).toBe(3);
    } finally {
      closeDb(db);
    }
  });

  it("file_churn_ingest survives dropAll() and fills only the gaps", () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createTables(db);
      createIndexes(db);
      insertFile(db, {
        path: "a.ts",
        content_hash: "h-a.ts",
        size: 1,
        line_count: 1,
        language: "ts",
        last_modified: 0,
        indexed_at: 0,
      });

      replaceIngestedFileChurn(db, [
        {
          file_path: "a.ts",
          commit_count: 7,
          weighted_commits: 6.5,
          lines_added: 20,
          lines_removed: 3,
          last_commit_at: "2026-06-01T00:00:00Z",
          churn_trend: "stable",
          computed_at: "2026-06-10T00:00:00Z",
        },
      ]);
      expect(
        db
          .query("SELECT commit_count FROM file_churn WHERE file_path = 'a.ts'")
          .get(),
      ).toEqual({ commit_count: 7 });

      dropAll(db);
      createTables(db);
      createIndexes(db);
      const ingestCount = () =>
        (
          db
            .query<{ n: number }>("SELECT COUNT(*) AS n FROM file_churn_ingest")
            .get() as { n: number }
        ).n;
      expect(ingestCount()).toBe(1);

      insertFile(db, {
        path: "a.ts",
        content_hash: "h-a.ts",
        size: 1,
        line_count: 1,
        language: "ts",
        last_modified: 0,
        indexed_at: 0,
      });

      replaceFileChurn(db, [], "git");
      expect(
        db
          .query("SELECT commit_count FROM file_churn WHERE file_path = 'a.ts'")
          .get(),
      ).toEqual({ commit_count: 7 });
      expect(ingestCount()).toBe(1);

      replaceFileChurn(
        db,
        [
          {
            file_path: "a.ts",
            commit_count: 3,
            weighted_commits: 2.5,
            lines_added: 11,
            lines_removed: 4,
            last_commit_at: "2026-06-02T00:00:00Z",
            churn_trend: null,
            computed_at: "2026-06-11T00:00:00Z",
          },
        ],
        "git",
      );
      expect(
        db
          .query("SELECT commit_count FROM file_churn WHERE file_path = 'a.ts'")
          .get(),
      ).toEqual({ commit_count: 3 });

      fillIngestedChurnGaps(db);
      expect(
        db
          .query("SELECT commit_count FROM file_churn WHERE file_path = 'a.ts'")
          .get(),
      ).toEqual({ commit_count: 3 });

      replaceFileChurn(db, [], "git");
      fillIngestedChurnGaps(db);
      expect(
        db
          .query("SELECT commit_count FROM file_churn WHERE file_path = 'a.ts'")
          .get(),
      ).toEqual({ commit_count: 7 });
      expect(
        (
          db
            .query<{ n: number }>("SELECT COUNT(*) AS n FROM file_churn")
            .get() as {
            n: number;
          }
        ).n,
      ).toBe(1);
    } finally {
      closeDb(db);
    }
  });

  it("rolls back both churn tables when a row fails mid-write", () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createTables(db);
      createIndexes(db);
      for (const path of ["a.ts", "b.ts"]) {
        insertFile(db, {
          path,
          content_hash: `h-${path}`,
          size: 1,
          line_count: 1,
          language: "ts",
          last_modified: 0,
          indexed_at: 0,
        });
      }
      const row = (file_path: string, commit_count: number) => ({
        file_path,
        commit_count,
        weighted_commits: commit_count / 2,
        lines_added: 1,
        lines_removed: 0,
        last_commit_at: null,
        churn_trend: null,
        computed_at: "2026-06-10T00:00:00Z",
      });
      replaceIngestedFileChurn(db, [row("a.ts", 7), row("b.ts", 8)]);

      const snapshot = () => ({
        ingest: db
          .query(
            "SELECT file_path, commit_count FROM file_churn_ingest ORDER BY file_path",
          )
          .all(),
        churn: db
          .query(
            "SELECT file_path, commit_count, source FROM file_churn ORDER BY file_path",
          )
          .all(),
      });
      const before = snapshot();
      expect(before.ingest).toEqual([
        { file_path: "a.ts", commit_count: 7 },
        { file_path: "b.ts", commit_count: 8 },
      ]);
      expect(before.churn).toHaveLength(2);

      expect(() =>
        replaceIngestedFileChurn(db, [row("b.ts", 99), row("b.ts", 98)]),
      ).toThrow();
      expect(snapshot()).toEqual(before);
    } finally {
      closeDb(db);
    }
  });

  it("never prunes file_churn_ingest against a thin files snapshot", () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createTables(db);
      createIndexes(db);
      insertFile(db, {
        path: "a.ts",
        content_hash: "h-a.ts",
        size: 1,
        line_count: 1,
        language: "ts",
        last_modified: 0,
        indexed_at: 0,
      });
      replaceIngestedFileChurn(db, [
        {
          file_path: "a.ts",
          commit_count: 7,
          weighted_commits: 6.5,
          lines_added: 20,
          lines_removed: 3,
          last_commit_at: null,
          churn_trend: null,
          computed_at: "2026-06-10T00:00:00Z",
        },
      ]);

      db.run("DELETE FROM files");
      pruneFileChurnOrphans(db);
      fillIngestedChurnGaps(db);
      expect(
        db.query("SELECT 1 FROM file_churn WHERE file_path = 'a.ts'").get(),
      ).toBeNull();
      expect(
        db
          .query("SELECT 1 FROM file_churn_ingest WHERE file_path = 'a.ts'")
          .get(),
      ).not.toBeNull();

      insertFile(db, {
        path: "a.ts",
        content_hash: "h-a.ts",
        size: 1,
        line_count: 1,
        language: "ts",
        last_modified: 0,
        indexed_at: 0,
      });
      fillIngestedChurnGaps(db);
      expect(db.query("SELECT commit_count FROM file_churn").get()).toEqual({
        commit_count: 7,
      });
    } finally {
      closeDb(db);
    }
  });

  it("detects a v27 schema and preserves user-data tables across rebuild", () => {
    const db = openCodemapDatabase(":memory:");
    try {
      const v27Sql = readFileSync(
        join(import.meta.dir, "../fixtures/db/schema-v27.sql"),
        "utf-8",
      );
      db.run(v27Sql);
      setMeta(db, "schema_version", "27");

      db.run(
        `INSERT INTO files (path, content_hash, size, line_count, language, last_modified, indexed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ["legacy.ts", "v27", 1, 1, "ts", 0, 0],
      );

      upsertQueryBaseline(db, {
        name: "fan-out",
        recipe_id: "fan-out",
        sql: "SELECT 1",
        rows_json: "[]",
        row_count: 0,
        git_ref: "v27-head",
        created_at: 1,
      });
      db.run(
        `INSERT INTO coverage (file_path, name, line_start, coverage_pct, hit_statements, total_statements)
         VALUES (?, ?, ?, ?, ?, ?)`,
        ["legacy.ts", "fn", 1, 100.0, 1, 1],
      );
      db.run(
        "INSERT INTO recipe_recency (recipe_id, last_run_at, run_count) VALUES (?, ?, ?)",
        ["fan-out", 1_700_000_000_000, 3],
      );

      expect(
        db
          .query<{ name: string }>(
            "SELECT name FROM sqlite_master WHERE type='table' AND name='jsx_elements'",
          )
          .get(),
      ).toBeNull();

      expect(schemaNeedsRebuild(db)).toBe(true);
      dropAll(db);
      createSchema(db);

      expect(getMeta(db, "schema_version")).toBe(String(SCHEMA_VERSION));
      expect(
        db
          .query<{ name: string }>(
            "SELECT name FROM sqlite_master WHERE type='table' AND name='jsx_elements'",
          )
          .get()?.name,
      ).toBe("jsx_elements");
      expect(
        (
          db
            .query<{ n: number }>(
              "SELECT COUNT(*) AS n FROM pragma_table_info('files') WHERE name IN ('is_barrel', 'has_side_effects')",
            )
            .get() as { n: number }
        ).n,
      ).toBe(2);
      expect(
        (
          db
            .query<{ n: number }>(
              "SELECT COUNT(*) AS n FROM pragma_table_info('symbols') WHERE name = 'cognitive_complexity'",
            )
            .get() as { n: number }
        ).n,
      ).toBe(1);

      expect(listQueryBaselines(db).map((b) => b.name)).toEqual(["fan-out"]);
      expect(getQueryBaseline(db, "fan-out")?.git_ref).toBe("v27-head");
      expect(
        (db.query("SELECT COUNT(*) AS n FROM coverage").get() as { n: number })
          .n,
      ).toBe(1);
      expect(
        (
          db
            .query<{ recipe_id: string; run_count: number }>(
              "SELECT recipe_id, run_count FROM recipe_recency",
            )
            .get() as { recipe_id: string; run_count: number }
        ).run_count,
      ).toBe(3);

      expect(
        (db.query("SELECT COUNT(*) AS n FROM files").get() as { n: number }).n,
      ).toBe(0);
    } finally {
      closeDb(db);
    }
  });

  it("query_baselines survives dropAll() — the schema-rebuild contract", () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createTables(db);
      upsertQueryBaseline(db, {
        name: "fan-out",
        recipe_id: "fan-out",
        sql: "SELECT 1",
        rows_json: "[]",
        row_count: 0,
        git_ref: null,
        created_at: 1,
      });

      dropAll(db);
      createTables(db);

      expect(listQueryBaselines(db).map((b) => b.name)).toEqual(["fan-out"]);
      expect(getQueryBaseline(db, "fan-out")?.recipe_id).toBe("fan-out");
    } finally {
      closeDb(db);
    }
  });
});

it("dropAll() drops the removed tables of an older index", () => {
  const db = openCodemapDatabase(":memory:");
  try {
    for (const table of REMOVED_TABLE_HINTS.keys())
      db.run(`CREATE TABLE ${table} (id INTEGER)`);
    dropAll(db);
    expect(
      db.query("SELECT name FROM sqlite_schema WHERE type = 'table'").all(),
    ).toEqual([]);
  } finally {
    closeDb(db);
  }
});

describe("tables that dropAll() keeps", () => {
  it("let ingested churn of an older index stay, and take rows without lines", () => {
    const db = openCodemapDatabase(":memory:");
    const row = {
      commit_count: 7,
      weighted_commits: 6.5,
      last_commit_at: null,
      churn_trend: null,
      computed_at: "2026-06-10T00:00:00Z",
    };
    const old = {
      ...row,
      file_path: "a.ts",
      lines_added: 20,
      lines_removed: 3,
    };
    const added = {
      ...row,
      file_path: "b.ts",
      lines_added: null,
      lines_removed: null,
    };
    const stored = () => db.query("SELECT * FROM file_churn_ingest").all();
    try {
      db.run(
        "CREATE TABLE file_churn_ingest (file_path TEXT PRIMARY KEY, commit_count INTEGER NOT NULL, weighted_commits REAL NOT NULL, lines_added INTEGER NOT NULL, lines_removed INTEGER NOT NULL, last_commit_at TEXT, churn_trend TEXT, computed_at TEXT NOT NULL) STRICT",
      );
      db.run(
        "INSERT INTO file_churn_ingest VALUES ('a.ts', 7, 6.5, 20, 3, NULL, NULL, '2026-06-10T00:00:00Z')",
      );
      for (let rebuild = 0; rebuild < 2; rebuild++) {
        dropAll(db);
        createTables(db);
        expect(stored()).toEqual([old]);
      }
      replaceIngestedFileChurn(db, [added]);
      expect(stored()).toEqual([added]);
    } finally {
      closeDb(db);
    }
  });

  it("have the shape that every released index gets, so another shape needs a migration", () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createTables(db);
      dropAll(db);
      const definitions = db
        .query<{ sql: string }>(
          "SELECT sql FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .all();
      expect(definitions.map(({ sql }) => sql.replace(/\s+/g, " ")))
        .toMatchInlineSnapshot(`
        [
          "CREATE TABLE coverage ( file_path TEXT NOT NULL, name TEXT NOT NULL, line_start INTEGER NOT NULL, coverage_pct REAL, hit_statements INTEGER NOT NULL, total_statements INTEGER NOT NULL, PRIMARY KEY (file_path, name, line_start) ) STRICT, WITHOUT ROWID",
          "CREATE TABLE file_churn_ingest ( file_path TEXT PRIMARY KEY, commit_count INTEGER NOT NULL, weighted_commits REAL NOT NULL, lines_added INTEGER, lines_removed INTEGER, last_commit_at TEXT, churn_trend TEXT, computed_at TEXT NOT NULL ) STRICT",
          "CREATE TABLE query_baselines ( name TEXT PRIMARY KEY, recipe_id TEXT, sql TEXT NOT NULL, rows_json TEXT NOT NULL, row_count INTEGER NOT NULL, git_ref TEXT, created_at INTEGER NOT NULL ) STRICT",
          "CREATE TABLE recipe_recency ( recipe_id TEXT PRIMARY KEY, last_run_at INTEGER NOT NULL, run_count INTEGER NOT NULL DEFAULT 1 ) STRICT, WITHOUT ROWID",
        ]
      `);
    } finally {
      closeDb(db);
    }
  });
});

describe("countParseErrorFiles", () => {
  it("returns 0 for an index created before the parse_errors table existed", () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createTables(db);
      db.run("DROP TABLE parse_errors");
      expect(countParseErrorFiles(db)).toBe(0);
    } finally {
      closeDb(db);
    }
  });
});

describe("indexing one file again", () => {
  function withFile(run: (db: CodemapDatabase) => void): void {
    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      insertFile(db, {
        path: "a.ts",
        content_hash: "h",
        size: 1,
        line_count: 1,
        language: "ts",
        last_modified: 0,
        indexed_at: 0,
      });
      run(db);
    } finally {
      closeDb(db);
    }
  }

  const symbol = (name: string): SymbolRow => ({
    file_path: "a.ts",
    name,
    kind: "function",
    line_start: 1,
    line_end: 1,
    signature: `${name}()`,
    is_exported: 0,
    is_default_export: 0,
    members: null,
    doc_comment: null,
    value: null,
    parent_name: null,
    visibility: null,
  });

  const count = (db: CodemapDatabase, table: string) =>
    db.query<{ n: number }>(`SELECT count(*) AS n FROM ${table}`).get()?.n;

  it("clears the text of a file whose symbol stays", () => {
    withFile((db) => {
      insertSymbols(db, [symbol("kept"), symbol("gone")]);
      insertSourceFts(db, "a.ts", "text");
      clearFileData(db, "a.ts", [1]);
      expect(count(db, "symbols")).toBe(1);
      expect(count(db, "source_fts")).toBe(0);
    });
  });

  it("never gives a symbol the id of a deleted one", () => {
    withFile((db) => {
      insertSymbols(db, [symbol("kept"), symbol("gone")]);
      clearFileData(db, "a.ts", [1]);
      expect(
        replaceSymbols(db, [symbol("kept"), symbol("added")], [1, undefined]),
      ).toEqual([1, 3]);
    });
  });

  it("links a test to its suite after rows were deleted", () => {
    const suite = (
      name: string,
      parent_index: number | null,
    ): TestSuiteRow => ({
      file_path: "a.ts",
      name,
      kind: "describe",
      line_start: 1,
      line_end: 1,
      parent_index,
      is_skipped: 0,
      is_only: 0,
      is_todo: 0,
      is_conditional: 0,
      framework: "bun-test",
    });
    withFile((db) => {
      insertTestSuites(db, [suite("old", null)]);
      db.run("DELETE FROM test_suites");
      insertTestSuites(db, [suite("outer", null), suite("inner", 0)]);
      expect(
        db
          .query(
            `SELECT p.name FROM test_suites c
             JOIN test_suites p ON p.id = c.parent_suite_id`,
          )
          .all(),
      ).toEqual([{ name: "outer" }]);
    });
  });
});

describe("bulk inserts", () => {
  it("prepare few statements, because each stays in memory for the whole run", () => {
    const statements = new Set<string>();
    const db: CodemapDatabase = {
      ...openCodemapDatabase(":memory:"),
      run: (sql) => void statements.add(sql),
    };
    for (let rows = 1; rows <= 2000; rows++) {
      insertCssKeyframes(
        db,
        Array(rows).fill({ file_path: "a.css", name: "a", line_number: 1 }),
      );
    }
    expect(statements.size).toBeLessThan(80);
  });
});

describe("the ephemeral database", () => {
  const start = () =>
    initCodemap(
      resolveCodemapConfig(import.meta.dir, undefined, { ephemeral: true }),
    );

  it("refuses a read before the index is built", () => {
    start();
    expect(() => openReadonlyDb()).toThrow("is not built yet");
  });

  it("is a new one after a new start, whatever happens to the old one", () => {
    start();
    const old = getEphemeralDatabase();
    start();
    const current = getEphemeralDatabase();
    markEphemeralIndexBuilt(old);
    expect(isEphemeralIndexBuilt()).toBe(false);
    expect(() => old.query("SELECT 1").get()).toThrow();
    expect(current.query("SELECT 1 AS n").get()).toEqual({ n: 1 });
  });
});
