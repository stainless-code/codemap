import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

import {
  closeDb,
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
  getQueryBaseline,
  insertFile,
  insertSymbols,
  listQueryBaselines,
  replaceFileChurn,
  replaceIngestedFileChurn,
  adoptLegacyIngestedChurn,
  legacyChurnRefusalMessage,
  pruneFileChurnOrphans,
  SCHEMA_VERSION,
  schemaNeedsRebuild,
  setMeta,
  upsertQueryBaseline,
  upsertSourceFts,
} from "./db";
import { openCodemapDatabase } from "./sqlite-db";
import type { BindValues, CodemapDatabase } from "./sqlite-db";

// `better-sqlite3` is the adapter Node runs (src/sqlite-db.ts openRaw). Its
// `.get()` returns `undefined` for a miss where `bun:sqlite` returns `null`, so
// a no-row check in db.ts must hold under both. Loaded lazily and skipped when
// the native binding is unavailable instead of failing the whole suite.
//
// `require` succeeding is not enough: the JS wrapper loads while its compiled
// `.node` binary may not (ABI mismatch, no prebuild for this platform), and
// that throws at construction instead. Construct once inside the guard so the
// suite skips rather than fails in that case.
let BetterSqlite: typeof import("better-sqlite3") | null = null;
try {
  const ctor = createRequire(import.meta.url)(
    "better-sqlite3",
  ) as typeof import("better-sqlite3");
  new ctor(":memory:").close();
  BetterSqlite = ctor;
} catch {
  BetterSqlite = null;
}

/** Minimal `CodemapDatabase` over `better-sqlite3` (Node's miss value). */
function openBetterSqliteDatabase(): CodemapDatabase & { raw: any } {
  if (!BetterSqlite) throw new Error("better-sqlite3 is unavailable");
  const raw = new BetterSqlite(":memory:");
  return {
    raw,
    run(sql: string, params?: BindValues) {
      const stmt = raw.prepare(sql);
      if (params !== undefined && params.length > 0) stmt.run(...params);
      else stmt.run();
    },
    query<T>(sql: string) {
      const stmt = raw.prepare(sql);
      return {
        get: (...params: unknown[]) => stmt.get(...params) as T | undefined,
        all: (...params: unknown[]) => stmt.all(...params) as T[],
      };
    },
    transaction<T>(fn: () => T): () => T {
      return raw.transaction(fn) as unknown as () => T;
    },
    close() {
      raw.close();
    },
  };
}

describe("createTables() DDL — Node split-on-`;` invariant", () => {
  // `bun test` masks this regression class; see `.agents/lessons.md`
  // "Semicolons inside `--` line comments in `db.ts` DDL strings".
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

  it("refuses earlier indexes missing imported token positions", () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      db.run("ALTER TABLE import_specifiers DROP COLUMN imported_line");
      db.run("ALTER TABLE import_specifiers DROP COLUMN imported_column");
      setMeta(db, "last_indexed_commit", "stale");

      expect(() => createSchema(db)).toThrow("Run `codemap --full`.");

      expect(getMeta(db, "last_indexed_commit")).toBe("stale");
      expect(getMeta(db, "schema_version")).toBe(String(SCHEMA_VERSION));
      expect(
        db
          .query(
            "SELECT name FROM pragma_table_info('import_specifiers') WHERE name IN ('imported_line', 'imported_column') ORDER BY name",
          )
          .all(),
      ).toEqual([]);
    } finally {
      closeDb(db);
    }
  });

  it("refuses earlier v41 indexes missing the evented_calls substrate", () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      db.run("DROP TABLE evented_calls");

      expect(schemaNeedsRebuild(db)).toBe(true);
      expect(() => createSchema(db)).toThrow("Run `codemap --full`.");

      dropAll(db);
      createSchema(db);
      expect(
        db
          .query<{ name: string }>(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'evented_calls'",
          )
          .get()?.name,
      ).toBe("evented_calls");
    } finally {
      closeDb(db);
    }
  });

  it("refuses earlier v41 indexes missing the receiver identity columns", () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      db.run("DROP INDEX idx_evented_calls_key");
      db.run("ALTER TABLE evented_calls DROP COLUMN receiver_key");

      expect(schemaNeedsRebuild(db)).toBe(true);
      expect(() => createSchema(db)).toThrow("Run `codemap --full`.");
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

      // Both tables are additive and config-derived, so a missing pair is not
      // worth a full re-parse: `createSchema` recreates them and the next index
      // pass reconciles them from config.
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

  it("refuses earlier v41 indexes missing churn provenance and rebuilds once", () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      // A dev v41 index built before `file_churn.source` existed. SCHEMA_VERSION
      // is still 41 (v41 is unreleased), so the same-version check must catch it.
      db.run("ALTER TABLE file_churn DROP COLUMN source");

      expect(schemaNeedsRebuild(db)).toBe(true);
      expect(() => createSchema(db)).toThrow("Run `codemap --full`.");

      dropAll(db);
      createSchema(db);
      expect(
        db
          .query(
            "SELECT name FROM pragma_table_info('file_churn') WHERE name = 'source'",
          )
          .get(),
      ).toEqual({ name: "source" });
      expect(schemaNeedsRebuild(db)).toBe(false);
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

      // Re-saving with the same name overwrites in place.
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

      // Second baseline coexists.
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
      // Sorted DESC by created_at — pre-refactor first.
      expect(list.map((b) => b.name)).toEqual(["pre-refactor", "fan-out"]);
      expect(list[0]).not.toHaveProperty("rows_json"); // summary view omits payload

      expect(deleteQueryBaseline(db, "pre-refactor")).toBe(true);
      expect(deleteQueryBaseline(db, "pre-refactor")).toBe(false); // already gone
      expect(listQueryBaselines(db).map((b) => b.name)).toEqual(["fan-out"]);
    } finally {
      closeDb(db);
    }
  });

  it("coverage table round-trips, survives dropAll(), and orphan sweep removes deleted-file rows", () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createTables(db);
      createIndexes(db);

      // Two files; the second will be deleted to exercise the orphan-cleanup
      // DELETE that lives in application/coverage-engine.ts (D6).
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

      // Natural-key insert (no FK to symbols.id; D6).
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
          0, // total = 0 → coverage_pct NULL (D5 edge)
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

      // dropAll() drops symbols + indices + every CASCADE-bearing table; the
      // headline contract for coverage (D6) is that user rows survive that path.
      dropAll(db);
      createTables(db);
      createIndexes(db);
      expect(
        (db.query("SELECT COUNT(*) AS n FROM coverage").get() as { n: number })
          .n,
      ).toBe(3);

      // After --full reindex, files would normally be re-inserted by the
      // indexer. Simulate "b.ts was deleted from the project before re-index"
      // by re-inserting only a.ts.
      insertFile(db, {
        path: "a.ts",
        content_hash: "h-a.ts",
        size: 1,
        line_count: 1,
        language: "ts",
        last_modified: 0,
        indexed_at: 0,
      });

      // Orphan-cleanup DELETE — lives in application/coverage-engine.ts at the
      // end of every ingest. Exercised here so a future schema refactor can't
      // silently break the contract that motivated D6 (no FK / CASCADE).
      db.run(
        "DELETE FROM coverage WHERE file_path NOT IN (SELECT path FROM files)",
      );

      const remaining = db
        .query("SELECT file_path FROM coverage ORDER BY file_path, line_start")
        .all() as Array<{ file_path: string }>;
      expect(remaining.map((r) => r.file_path)).toEqual(["a.ts", "a.ts"]);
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

      // dropAll() is what --full / SCHEMA_VERSION rebuilds invoke. Derived
      // churn is dropped; the user-data copy must survive.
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

      // A derived pass writes only its own paths: everything it left empty is
      // filled from the preserved copy.
      replaceFileChurn(db, [], "git");
      expect(
        db
          .query("SELECT commit_count FROM file_churn WHERE file_path = 'a.ts'")
          .get(),
      ).toEqual({ commit_count: 7 });
      expect(ingestCount()).toBe(1);

      // A derived row for the same path wins over the preserved copy.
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

      // ... and a later gap fill never overrides it.
      fillIngestedChurnGaps(db);
      expect(
        db
          .query("SELECT commit_count FROM file_churn WHERE file_path = 'a.ts'")
          .get(),
      ).toEqual({ commit_count: 3 });

      // No derived row for the path: the gap fill applies, filtered to
      // indexed paths.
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

      // Empty index pass: prune drops the derived row, keeps the user row, and
      // the gap fill has nothing to filter in because `files` is empty.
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

      // File back in scope: the preserved row fills the gap again.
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

  it.skipIf(BetterSqlite === null)(
    "detects a missing provenance column through the Node adapter's undefined miss",
    () => {
      // A pre-#380 `file_churn` (no `source` column) plus the preserved table a
      // legacy adoption creates, built straight on better-sqlite3 so `.get()`
      // answers `undefined` for a miss exactly as it does under Node.
      const db = openBetterSqliteDatabase();
      try {
        expect(db.query("SELECT 1 AS one WHERE 0").get()).toBeUndefined();
        db.raw.exec(`
          CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
          CREATE TABLE file_churn (
            file_path TEXT PRIMARY KEY,
            commit_count INTEGER NOT NULL,
            weighted_commits REAL NOT NULL,
            lines_added INTEGER NOT NULL,
            lines_removed INTEGER NOT NULL,
            last_commit_at TEXT,
            churn_trend TEXT,
            computed_at TEXT NOT NULL
          ) STRICT;
          CREATE TABLE file_churn_ingest (
            file_path        TEXT PRIMARY KEY,
            commit_count     INTEGER NOT NULL,
            weighted_commits REAL NOT NULL,
            lines_added      INTEGER NOT NULL,
            lines_removed    INTEGER NOT NULL,
            last_commit_at   TEXT,
            churn_trend      TEXT,
            computed_at      TEXT NOT NULL
          ) STRICT;
          INSERT INTO meta (key, value) VALUES ('schema_version', '40');
          INSERT INTO file_churn (file_path, commit_count, weighted_commits, lines_added, lines_removed, last_commit_at, churn_trend, computed_at)
            VALUES ('a.ts', 42, 40.5, 7, 2, NULL, NULL, '2026-06-10T00:00:00Z');
        `);

        // Must not take the provenance branch (which would run
        // `WHERE source = 'manual'` against a table without the column).
        adoptLegacyIngestedChurn(db, { derivedSourceAvailable: true });
        expect(
          db.query("SELECT file_path FROM file_churn_ingest").all(),
        ).toEqual([]);

        // ... and still adopts under the no-derived-source rule.
        adoptLegacyIngestedChurn(db, { derivedSourceAvailable: false });
        expect(
          db
            .query("SELECT file_path, commit_count FROM file_churn_ingest")
            .all(),
        ).toEqual([{ file_path: "a.ts", commit_count: 42 }]);
      } finally {
        db.close();
      }
    },
  );

  it("adopts legacy file_churn rows only when no derived source exists", () => {
    const legacyRow =
      "INSERT INTO file_churn (file_path, commit_count, weighted_commits, lines_added, lines_removed, last_commit_at, churn_trend, computed_at) VALUES ('a.ts', 42, 40.5, 7, 2, NULL, NULL, '2026-06-10T00:00:00Z')";
    // A pre-#380 index: no `source` column, so provenance is unknowable.
    const setupLegacy = () => {
      const db = openCodemapDatabase(":memory:");
      createTables(db);
      createIndexes(db);
      db.run("ALTER TABLE file_churn DROP COLUMN source");
      insertFile(db, {
        path: "a.ts",
        content_hash: "h-a.ts",
        size: 1,
        line_count: 1,
        language: "ts",
        last_modified: 0,
        indexed_at: 0,
      });
      db.run(legacyRow);
      return db;
    };

    const derived = setupLegacy();
    try {
      adoptLegacyIngestedChurn(derived, { derivedSourceAvailable: true });
      expect(derived.query("SELECT 1 FROM file_churn_ingest").get()).toBeNull();
    } finally {
      closeDb(derived);
    }

    // Pre-#380 manual ingest on a non-git root: no provenance key, no `json|`
    // marker either, but no derived source can recompute the row.
    const legacy = setupLegacy();
    try {
      adoptLegacyIngestedChurn(legacy, { derivedSourceAvailable: false });
      expect(
        legacy
          .query(
            "SELECT commit_count FROM file_churn_ingest WHERE file_path = 'a.ts'",
          )
          .get(),
      ).toEqual({ commit_count: 42 });
    } finally {
      closeDb(legacy);
    }
  });

  it("adopts legacy rows for paths Git does not track", () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createTables(db);
      createIndexes(db);
      db.run("ALTER TABLE file_churn DROP COLUMN source");
      for (const [path, count] of [
        ["tracked.ts", 7],
        ["untracked.ts", 42],
      ] as const) {
        insertFile(db, {
          path,
          content_hash: `h-${path}`,
          size: 1,
          line_count: 1,
          language: "ts",
          last_modified: 0,
          indexed_at: 0,
        });
        db.run(
          `INSERT INTO file_churn (file_path, commit_count, weighted_commits, lines_added, lines_removed, last_commit_at, churn_trend, computed_at) VALUES (?, ?, ?, 1, 0, NULL, NULL, '2026-06-10T00:00:00Z')`,
          [path, count, count],
        );
      }

      // A repository-level derived source exists, but Git can never recompute
      // a churn row for an untracked path: that row is the user's by
      // definition, so it must survive the rebuild that follows.
      adoptLegacyIngestedChurn(db, {
        derivedSourceAvailable: true,
        trackedPaths: new Set(["tracked.ts"]),
      });
      expect(
        db
          .query(
            "SELECT file_path, commit_count FROM file_churn_ingest ORDER BY file_path",
          )
          .all(),
      ).toEqual([{ file_path: "untracked.ts", commit_count: 42 }]);

      // No Git answer at all while a derived source exists: nothing can tell a
      // manual row from a derived one, so adoption refuses (see the refusal
      // test below) instead of guessing.
      const noGit = openCodemapDatabase(":memory:");
      try {
        createTables(noGit);
        createIndexes(noGit);
        noGit.run("ALTER TABLE file_churn DROP COLUMN source");
        insertFile(noGit, {
          path: "a.ts",
          content_hash: "h-a.ts",
          size: 1,
          line_count: 1,
          language: "ts",
          last_modified: 0,
          indexed_at: 0,
        });
        noGit.run(
          "INSERT INTO file_churn (file_path, commit_count, weighted_commits, lines_added, lines_removed, last_commit_at, churn_trend, computed_at) VALUES ('a.ts', 42, 40.5, 7, 2, NULL, NULL, '2026-06-10T00:00:00Z')",
        );
        expect(
          adoptLegacyIngestedChurn(noGit, {
            derivedSourceAvailable: true,
            trackedPaths: null,
          }).ok,
        ).toBe(false);
        expect(noGit.query("SELECT 1 FROM file_churn_ingest").get()).toBeNull();
      } finally {
        closeDb(noGit);
      }
    } finally {
      closeDb(db);
    }
  });

  it("merges legacy adoption per row instead of aborting on a populated set", () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createTables(db);
      createIndexes(db);
      db.run("ALTER TABLE file_churn DROP COLUMN source");
      for (const [path, count] of [
        ["a.ts", 1],
        ["b.ts", 2],
      ] as const) {
        insertFile(db, {
          path,
          content_hash: `h-${path}`,
          size: 1,
          line_count: 1,
          language: "ts",
          last_modified: 0,
          indexed_at: 0,
        });
        db.run(
          `INSERT INTO file_churn (file_path, commit_count, weighted_commits, lines_added, lines_removed, last_commit_at, churn_trend, computed_at) VALUES (?, ?, ?, 1, 0, NULL, NULL, '2026-06-10T00:00:00Z')`,
          [path, count, count],
        );
      }
      // A dev v41 index that already adopted one row: the rest must still be
      // merged, not skipped because the preserved table is no longer empty.
      db.run(
        "INSERT INTO file_churn_ingest (file_path, commit_count, weighted_commits, lines_added, lines_removed, last_commit_at, churn_trend, computed_at) VALUES ('a.ts', 1, 1, 1, 0, NULL, NULL, '2026-06-10T00:00:00Z')",
      );

      adoptLegacyIngestedChurn(db, { derivedSourceAvailable: false });
      expect(
        db
          .query(
            "SELECT file_path, commit_count FROM file_churn_ingest ORDER BY file_path",
          )
          .all(),
      ).toEqual([
        { file_path: "a.ts", commit_count: 1 },
        { file_path: "b.ts", commit_count: 2 },
      ]);
    } finally {
      closeDb(db);
    }
  });

  it("refuses an unclassifiable legacy table and drops nothing", () => {
    const setup = () => {
      const db = openCodemapDatabase(":memory:");
      createSchema(db);
      db.run("ALTER TABLE file_churn DROP COLUMN source");
      db.run("DROP TABLE file_churn_ingest");
      insertFile(db, {
        path: "a.ts",
        content_hash: "h-a.ts",
        size: 1,
        line_count: 1,
        language: "ts",
        last_modified: 0,
        indexed_at: 0,
      });
      db.run(
        "INSERT INTO file_churn (file_path, commit_count, weighted_commits, lines_added, lines_removed, last_commit_at, churn_trend, computed_at) VALUES ('a.ts', 42, 40.5, 7, 2, NULL, NULL, '2026-06-10T00:00:00Z')",
      );
      return db;
    };

    // A `churn.file` is configured (derived source) but Git cannot list tracked
    // files (no repository): every row would look recomputable, so the rebuild
    // must stop before `dropAll()` instead of silently dropping user data.
    const refused = setup();
    try {
      const result = adoptLegacyIngestedChurn(refused, {
        derivedSourceAvailable: true,
        trackedPaths: null,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toBe(legacyChurnRefusalMessage(1));
      expect(result.error).toContain("manual or derived");
      expect(result.error).toContain("--discard-legacy-churn");
      // Nothing was dropped and nothing was guessed — not even the preserved
      // table: refusing writes nothing at all.
      expect(
        refused.query("SELECT commit_count FROM file_churn").all(),
      ).toEqual([{ commit_count: 42 }]);
      expect(
        refused
          .query(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'file_churn_ingest'",
          )
          .get(),
      ).toBeNull();
    } finally {
      closeDb(refused);
    }

    // The explicit opt-out proceeds; it is the old drop-them behaviour.
    const discarded = setup();
    try {
      expect(
        adoptLegacyIngestedChurn(discarded, {
          derivedSourceAvailable: true,
          trackedPaths: null,
          discardLegacyChurn: true,
        }).ok,
      ).toBe(true);
      expect(
        discarded.query("SELECT 1 FROM file_churn_ingest").get(),
      ).toBeNull();
    } finally {
      closeDb(discarded);
    }
  });

  it("adopts on a legacy schema without running the current DDL", () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createSchema(db);
      insertFile(db, {
        path: "a.ts",
        content_hash: "h-a.ts",
        size: 1,
        line_count: 1,
        language: "ts",
        last_modified: 0,
        indexed_at: 0,
      });
      // Earlier-v41 shape: no churn provenance, no preserved table, and the
      // `evented_calls` column a later CREATE INDEX in the current DDL names.
      db.run("ALTER TABLE file_churn DROP COLUMN source");
      db.run("DROP TABLE file_churn_ingest");
      db.run(
        "INSERT INTO file_churn (file_path, commit_count, weighted_commits, lines_added, lines_removed, last_commit_at, churn_trend, computed_at) VALUES ('a.ts', 42, 40.5, 7, 2, NULL, NULL, '2026-06-10T00:00:00Z')",
      );
      db.run("DROP INDEX idx_evented_calls_key");
      db.run("ALTER TABLE evented_calls DROP COLUMN receiver_key");
      // A table only the current schema has: adoption must not create it — the
      // rebuild that follows is the only thing allowed to run the full DDL.
      db.run("DROP TABLE jsx_elements");

      expect(schemaNeedsRebuild(db)).toBe(true);
      expect(
        adoptLegacyIngestedChurn(db, { derivedSourceAvailable: false }),
      ).toEqual({ ok: true });

      expect(
        db
          .query(
            "SELECT file_path, commit_count FROM file_churn_ingest ORDER BY file_path",
          )
          .all(),
      ).toEqual([{ file_path: "a.ts", commit_count: 42 }]);
      expect(
        db
          .query(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'jsx_elements'",
          )
          .get(),
      ).toBeNull();
      // `dropAll()` + `createTables()` is what repairs the shape; adoption
      // leaves it exactly as it found it.
      expect(
        db
          .query(
            "SELECT 1 FROM pragma_table_info('evented_calls') WHERE name = 'receiver_key'",
          )
          .get(),
      ).toBeNull();
    } finally {
      closeDb(db);
    }
  });

  it("adopts only manual rows from a v41 index with per-row provenance", () => {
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
        "INSERT INTO file_churn (file_path, commit_count, weighted_commits, lines_added, lines_removed, last_commit_at, churn_trend, computed_at, source) VALUES ('a.ts', 1, 1, 1, 0, NULL, NULL, '2026-06-10T00:00:00Z', 'git')",
      );
      db.run(
        "INSERT INTO file_churn (file_path, commit_count, weighted_commits, lines_added, lines_removed, last_commit_at, churn_trend, computed_at, source) VALUES ('b.ts', 42, 40.5, 7, 2, NULL, NULL, '2026-06-10T00:00:00Z', 'manual')",
      );

      // A repository-level derived source must not matter: only `manual` rows
      // are user data, and only the ones the preserved set is missing.
      adoptLegacyIngestedChurn(db, { derivedSourceAvailable: true });
      expect(
        db
          .query(
            "SELECT file_path, commit_count FROM file_churn_ingest ORDER BY file_path",
          )
          .all(),
      ).toEqual([{ file_path: "b.ts", commit_count: 42 }]);

      // Idempotent: an existing preserved value wins.
      db.run("UPDATE file_churn_ingest SET commit_count = 7");
      adoptLegacyIngestedChurn(db, { derivedSourceAvailable: true });
      expect(
        db.query("SELECT commit_count FROM file_churn_ingest").all(),
      ).toEqual([{ commit_count: 7 }]);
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

      // Indexed rows are wiped on rebuild; user re-indexes with --full.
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

      // dropAll() is what `--full` and SCHEMA_VERSION-mismatch rebuilds invoke.
      // The headline contract of B.6 is that user baselines survive that path —
      // exercise it explicitly so a future schema refactor can't silently break it.
      dropAll(db);
      createTables(db);

      expect(listQueryBaselines(db).map((b) => b.name)).toEqual(["fan-out"]);
      expect(getQueryBaseline(db, "fan-out")?.recipe_id).toBe("fan-out");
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
