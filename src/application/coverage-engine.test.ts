import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  closeDb,
  createIndexes,
  createTables,
  insertFile,
  insertSymbols,
} from "../db";
import { openCodemapDatabase } from "../sqlite-db";
import {
  createOutsidePayload,
  linkOutside,
} from "../test-helpers/outside-payload";
import { tempDirs } from "../test-helpers/temp-dirs";
import { canCreateSymlinks } from "../test/symlink-capable";
import {
  ingestIstanbul,
  ingestLcov,
  ingestV8,
  upsertCoverageRows,
} from "./coverage-engine";
import type { IstanbulPayload, V8ScriptCoverage } from "./coverage-engine";

const tempDir = tempDirs();

const PROJECT_ROOT = "/repo";

function setupDb() {
  const db = openCodemapDatabase(":memory:");
  createTables(db);
  createIndexes(db);
  return db;
}

function indexedFile(path: string) {
  return {
    path,
    content_hash: `h-${path}`,
    size: 1,
    line_count: 100,
    language: "ts" as const,
    last_modified: 0,
    indexed_at: 0,
  };
}

function fnSym(
  file_path: string,
  name: string,
  line_start: number,
  line_end: number,
) {
  return {
    file_path,
    name,
    kind: "function",
    line_start,
    line_end,
    body_line_count: line_end - line_start + 1,
    signature: `${name}(): void`,
    is_exported: 1,
    is_default_export: 0,
    members: null,
    doc_comment: null,
    value: null,
    parent_name: null,
    visibility: null,
  };
}

describe("coverage-engine", () => {
  describe("upsertCoverageRows (shared core)", () => {
    it("aggregates statements per innermost symbol and computes pct", () => {
      const db = setupDb();
      try {
        insertFile(db, indexedFile("a.ts"));
        insertSymbols(db, [
          fnSym("a.ts", "outer", 1, 20),
          fnSym("a.ts", "inner", 5, 10),
        ]);
        const result = upsertCoverageRows({
          db,
          projectRoot: PROJECT_ROOT,
          format: "istanbul",
          sourcePath: "/repo/coverage/coverage-final.json",
          rows: [
            { file_path: "a.ts", line: 2, hit_count: 1 },
            { file_path: "a.ts", line: 6, hit_count: 1 },
            { file_path: "a.ts", line: 7, hit_count: 0 },
            { file_path: "a.ts", line: 15, hit_count: 1 },
          ],
        });
        expect(result.ingested).toEqual({ symbols: 2, files: 1 });

        const rows = db
          .query(
            "SELECT name, hit_statements, total_statements, coverage_pct FROM coverage ORDER BY name",
          )
          .all() as Array<{
          name: string;
          hit_statements: number;
          total_statements: number;
          coverage_pct: number | null;
        }>;
        expect(rows).toEqual([
          {
            name: "inner",
            hit_statements: 1,
            total_statements: 2,
            coverage_pct: 50,
          },
          {
            name: "outer",
            hit_statements: 2,
            total_statements: 2,
            coverage_pct: 100,
          },
        ]);
      } finally {
        closeDb(db);
      }
    });

    it("counts a statement outside every function for <module>", () => {
      const db = setupDb();
      try {
        insertFile(db, indexedFile("a.ts"));
        insertSymbols(db, [fnSym("a.ts", "fn", 10, 20)]);
        const result = upsertCoverageRows({
          db,
          projectRoot: PROJECT_ROOT,
          format: "istanbul",
          sourcePath: "/repo/coverage-final.json",
          rows: [
            { file_path: "a.ts", line: 1, hit_count: 1 },
            { file_path: "a.ts", line: 2, hit_count: 0 },
            { file_path: "a.ts", line: 15, hit_count: 1 },
          ],
        });
        expect(result.ingested.symbols).toBe(1);
        expect(
          db
            .query(
              "SELECT name, line_start, hit_statements, total_statements FROM coverage ORDER BY name",
            )
            .all(),
        ).toEqual([
          {
            name: "<module>",
            line_start: 0,
            hit_statements: 1,
            total_statements: 2,
          },
          {
            name: "fn",
            line_start: 10,
            hit_statements: 1,
            total_statements: 1,
          },
        ]);
      } finally {
        closeDb(db);
      }
    });

    it("symbol with zero statements gets no row (NULL via LEFT JOIN)", () => {
      const db = setupDb();
      try {
        insertFile(db, indexedFile("a.ts"));
        insertSymbols(db, [
          fnSym("a.ts", "ifaceLike", 1, 5),
          fnSym("a.ts", "fn", 10, 20),
        ]);
        upsertCoverageRows({
          db,
          projectRoot: PROJECT_ROOT,
          format: "istanbul",
          sourcePath: "/x",
          rows: [{ file_path: "a.ts", line: 12, hit_count: 1 }],
        });
        const names = (
          db.query("SELECT name FROM coverage ORDER BY name").all() as Array<{
            name: string;
          }>
        ).map((r) => r.name);
        expect(names).toEqual(["fn"]);
      } finally {
        closeDb(db);
      }
    });

    it("re-ingest replaces per-file rows (UPSERT idempotence)", () => {
      const db = setupDb();
      try {
        insertFile(db, indexedFile("a.ts"));
        insertSymbols(db, [fnSym("a.ts", "fn", 1, 10)]);
        const opts = {
          db,
          projectRoot: PROJECT_ROOT,
          format: "istanbul" as const,
          sourcePath: "/x",
        };
        upsertCoverageRows({
          ...opts,
          rows: [{ file_path: "a.ts", line: 2, hit_count: 0 }],
        });
        upsertCoverageRows({
          ...opts,
          rows: [{ file_path: "a.ts", line: 2, hit_count: 5 }],
        });
        const row = db
          .query("SELECT hit_statements, coverage_pct FROM coverage")
          .get() as { hit_statements: number; coverage_pct: number };
        expect(row).toEqual({ hit_statements: 1, coverage_pct: 100 });
      } finally {
        closeDb(db);
      }
    });

    it("orphan cleanup drops rows whose file no longer exists", () => {
      const db = setupDb();
      try {
        insertFile(db, indexedFile("a.ts"));
        insertFile(db, indexedFile("b.ts"));
        insertSymbols(db, [
          fnSym("a.ts", "fnA", 1, 5),
          fnSym("b.ts", "fnB", 1, 5),
        ]);
        upsertCoverageRows({
          db,
          projectRoot: PROJECT_ROOT,
          format: "istanbul",
          sourcePath: "/x",
          rows: [
            { file_path: "a.ts", line: 2, hit_count: 1 },
            { file_path: "b.ts", line: 2, hit_count: 1 },
          ],
        });
        db.run("DELETE FROM files WHERE path = ?", ["b.ts"]);
        const result = upsertCoverageRows({
          db,
          projectRoot: PROJECT_ROOT,
          format: "istanbul",
          sourcePath: "/x",
          rows: [{ file_path: "a.ts", line: 2, hit_count: 1 }],
        });
        expect(result.pruned_orphans).toBe(1);
        const paths = (
          db.query("SELECT file_path FROM coverage").all() as Array<{
            file_path: string;
          }>
        ).map((r) => r.file_path);
        expect(paths).toEqual(["a.ts"]);
      } finally {
        closeDb(db);
      }
    });

    it("file outside project root → skipped.unmatched_files", () => {
      const db = setupDb();
      try {
        insertFile(db, indexedFile("a.ts"));
        insertSymbols(db, [fnSym("a.ts", "fn", 1, 5)]);
        const result = upsertCoverageRows({
          db,
          projectRoot: PROJECT_ROOT,
          format: "istanbul",
          sourcePath: "/x",
          rows: [
            { file_path: "/elsewhere/x.ts", line: 1, hit_count: 1 },
            { file_path: "a.ts", line: 2, hit_count: 1 },
          ],
        });
        expect(result.skipped.unmatched_files).toBe(1);
        expect(result.ingested.files).toBe(1);
      } finally {
        closeDb(db);
      }
    });

    it("ingests a repository-relative SF path when the project is a subfolder", () => {
      const repo = tempDir("codemap-coverage-subfolder-");
      const project = join(repo, "packages", "ui");
      mkdirSync(join(repo, ".git"), { recursive: true });
      mkdirSync(join(project, "src"), { recursive: true });
      writeFileSync(join(project, "src", "index.ts"), "export const x = 1;\n");
      const db = setupDb();
      try {
        insertFile(db, indexedFile("src/index.ts"));
        insertSymbols(db, [fnSym("src/index.ts", "fn", 1, 5)]);
        const result = ingestLcov({
          db,
          projectRoot: project,
          payload:
            "TN:\nSF:packages/ui/src/index.ts\nFN:1,fn\nFNDA:1,fn\nDA:1,1\nLF:1\nLH:1\nend_of_file\n",
          sourcePath: "/x/lcov.info",
        });
        expect(result.ingested.files).toBe(1);
        expect(result.skipped.unmatched_files).toBe(0);
        const rows = db.query("SELECT file_path FROM coverage").all() as Array<{
          file_path: string;
        }>;
        expect(rows.map((r) => r.file_path)).toEqual(["src/index.ts"]);
      } finally {
        closeDb(db);
        rmSync(repo, { recursive: true, force: true });
      }
    });

    it("counts unindexed paths as unmatched and ingests nothing", () => {
      const db = setupDb();
      try {
        insertFile(db, indexedFile("a.ts"));
        insertSymbols(db, [fnSym("a.ts", "fn", 1, 5)]);
        const result = upsertCoverageRows({
          db,
          projectRoot: PROJECT_ROOT,
          format: "istanbul",
          sourcePath: "/x",
          rows: [{ file_path: "src/not-indexed.ts", line: 1, hit_count: 1 }],
        });
        expect(result.ingested.files).toBe(0);
        expect(result.skipped.unmatched_files).toBe(1);
      } finally {
        closeDb(db);
      }
    });

    it("writes the three coverage_last_ingested_* meta keys", () => {
      const db = setupDb();
      try {
        insertFile(db, indexedFile("a.ts"));
        insertSymbols(db, [fnSym("a.ts", "fn", 1, 5)]);
        upsertCoverageRows({
          db,
          projectRoot: PROJECT_ROOT,
          format: "lcov",
          sourcePath: "/repo/coverage/lcov.info",
          rows: [{ file_path: "a.ts", line: 2, hit_count: 1 }],
        });
        const meta = db
          .query<{ key: string; value: string }>(
            "SELECT key, value FROM meta WHERE key LIKE 'coverage_last_%' ORDER BY key",
          )
          .all() as Array<{ key: string; value: string }>;
        expect(meta.map((m) => m.key)).toEqual([
          "coverage_last_ingested_at",
          "coverage_last_ingested_format",
          "coverage_last_ingested_path",
        ]);
        const map = Object.fromEntries(meta.map((m) => [m.key, m.value]));
        expect(map.coverage_last_ingested_format).toBe("lcov");
        expect(map.coverage_last_ingested_path).toBe(
          "/repo/coverage/lcov.info",
        );
        expect(Number(map.coverage_last_ingested_at)).toBeGreaterThan(0);
      } finally {
        closeDb(db);
      }
    });

    it("normalises absolute paths to project-relative", () => {
      const db = setupDb();
      try {
        insertFile(db, indexedFile("src/api/client.ts"));
        insertSymbols(db, [fnSym("src/api/client.ts", "fn", 1, 5)]);
        upsertCoverageRows({
          db,
          projectRoot: PROJECT_ROOT,
          format: "istanbul",
          sourcePath: "/x",
          rows: [
            { file_path: "/repo/src/api/client.ts", line: 2, hit_count: 1 },
          ],
        });
        const path = (
          db.query("SELECT file_path FROM coverage").get() as {
            file_path: string;
          }
        ).file_path;
        expect(path).toBe("src/api/client.ts");
      } finally {
        closeDb(db);
      }
    });
  });

  describe("ingestIstanbul (parser)", () => {
    it("parses a real-shape Istanbul payload end-to-end", () => {
      const db = setupDb();
      try {
        insertFile(db, indexedFile("src/lib/cache.ts"));
        insertSymbols(db, [
          fnSym("src/lib/cache.ts", "get", 9, 15),
          fnSym("src/lib/cache.ts", "invalidate", 17, 23),
        ]);
        const payload: IstanbulPayload = {
          "/repo/src/lib/cache.ts": {
            path: "/repo/src/lib/cache.ts",
            statementMap: {
              "0": {
                start: { line: 10, column: 0 },
                end: { line: 10, column: 1 },
              },
              "1": {
                start: { line: 11, column: 0 },
                end: { line: 11, column: 1 },
              },
              "2": {
                start: { line: 18, column: 0 },
                end: { line: 18, column: 1 },
              },
            },
            s: { "0": 5, "1": 0, "2": 1 },
          },
        };
        const result = ingestIstanbul({
          db,
          projectRoot: PROJECT_ROOT,
          payload,
          sourcePath: "/repo/coverage/coverage-final.json",
        });
        expect(result).toMatchObject({
          ingested: { symbols: 2, files: 1 },
          format: "istanbul",
        });
        const rows = db
          .query(
            "SELECT name, hit_statements, total_statements FROM coverage ORDER BY name",
          )
          .all() as Array<{
          name: string;
          hit_statements: number;
          total_statements: number;
        }>;
        expect(rows).toEqual([
          { name: "get", hit_statements: 1, total_statements: 2 },
          { name: "invalidate", hit_statements: 1, total_statements: 1 },
        ]);
      } finally {
        closeDb(db);
      }
    });

    it("Istanbul + LCOV produce identical rows for equivalent inputs (cross-format equivalence)", () => {
      const istanbulDb = setupDb();
      const lcovDb = setupDb();
      try {
        for (const db of [istanbulDb, lcovDb]) {
          insertFile(db, indexedFile("src/lib/cache.ts"));
          insertSymbols(db, [fnSym("src/lib/cache.ts", "get", 9, 15)]);
        }
        ingestIstanbul({
          db: istanbulDb,
          projectRoot: PROJECT_ROOT,
          sourcePath: "/repo/coverage-final.json",
          payload: {
            "/repo/src/lib/cache.ts": {
              path: "/repo/src/lib/cache.ts",
              statementMap: {
                "0": {
                  start: { line: 10, column: 0 },
                  end: { line: 10, column: 1 },
                },
                "1": {
                  start: { line: 11, column: 0 },
                  end: { line: 11, column: 1 },
                },
              },
              s: { "0": 5, "1": 0 },
            },
          },
        });
        ingestLcov({
          db: lcovDb,
          projectRoot: PROJECT_ROOT,
          sourcePath: "/repo/lcov.info",
          payload: [
            "TN:",
            "SF:/repo/src/lib/cache.ts",
            "DA:10,5",
            "DA:11,0",
            "end_of_record",
            "",
          ].join("\n"),
        });
        const cols =
          "file_path, name, line_start, hit_statements, total_statements, coverage_pct";
        const istanbulRows = istanbulDb
          .query(`SELECT ${cols} FROM coverage`)
          .all();
        const lcovRows = lcovDb.query(`SELECT ${cols} FROM coverage`).all();
        expect(lcovRows).toEqual(istanbulRows);
      } finally {
        closeDb(istanbulDb);
        closeDb(lcovDb);
      }
    });

    it("counts an out-of-root file path as skipped.outside_root and never reads it", () => {
      const db = setupDb();
      try {
        insertFile(db, indexedFile("src/lib/cache.ts"));
        insertSymbols(db, [fnSym("src/lib/cache.ts", "get", 9, 15)]);
        const readSpy = spyOn(fs, "readFileSync");
        try {
          const result = ingestIstanbul({
            db,
            projectRoot: PROJECT_ROOT,
            sourcePath: "/repo/coverage-final.json",
            payload: {
              "/etc/passwd": {
                path: "/etc/passwd",
                statementMap: {
                  "0": {
                    start: { line: 1, column: 0 },
                    end: { line: 1, column: 1 },
                  },
                },
                s: { "0": 1 },
              },
              "/repo/src/lib/cache.ts": {
                path: "/repo/src/lib/cache.ts",
                statementMap: {
                  "0": {
                    start: { line: 10, column: 0 },
                    end: { line: 10, column: 1 },
                  },
                },
                s: { "0": 1 },
              },
            },
          });
          expect(readSpy.mock.calls.length).toBe(0);
          expect(result.skipped.outside_root).toBe(1);
          expect(result.ingested).toEqual({ symbols: 1, files: 1 });
        } finally {
          readSpy.mockRestore();
        }
      } finally {
        closeDb(db);
      }
    });

    it("tolerates malformed file entries (missing statementMap or s)", () => {
      const db = setupDb();
      try {
        insertFile(db, indexedFile("a.ts"));
        insertSymbols(db, [fnSym("a.ts", "fn", 1, 5)]);
        const result = ingestIstanbul({
          db,
          projectRoot: PROJECT_ROOT,
          sourcePath: "/x",
          payload: {
            "/repo/a.ts": {
              statementMap: {
                "0": {
                  start: { line: 2, column: 0 },
                  end: { line: 2, column: 1 },
                },
              },
              s: { "0": 1 },
            },
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            "/repo/broken.ts": { path: "/repo/broken.ts" } as any,
          },
        });
        expect(result.ingested.symbols).toBe(1);
      } finally {
        closeDb(db);
      }
    });
  });

  describe("ingestLcov (parser)", () => {
    function lcovDb() {
      const db = setupDb();
      insertFile(db, indexedFile("src/api/client.ts"));
      insertSymbols(db, [
        fnSym("src/api/client.ts", "fetchUser", 5, 12),
        fnSym("src/api/client.ts", "fetchPosts", 14, 20),
      ]);
      return db;
    }

    it("parses well-formed LCOV with multiple SF records", () => {
      const db = lcovDb();
      try {
        const lcov = [
          "TN:",
          "SF:/repo/src/api/client.ts",
          "FN:5,fetchUser",
          "FN:14,fetchPosts",
          "DA:6,3",
          "DA:7,3",
          "DA:15,0",
          "DA:16,0",
          "LF:4",
          "LH:2",
          "end_of_record",
          "",
        ].join("\n");
        const result = ingestLcov({
          db,
          projectRoot: PROJECT_ROOT,
          sourcePath: "/repo/lcov.info",
          payload: lcov,
        });
        expect(result.format).toBe("lcov");
        expect(result.ingested).toEqual({ symbols: 2, files: 1 });
        const rows = db
          .query(
            "SELECT name, hit_statements, total_statements, coverage_pct FROM coverage ORDER BY name",
          )
          .all() as Array<{
          name: string;
          hit_statements: number;
          total_statements: number;
          coverage_pct: number;
        }>;
        expect(rows).toEqual([
          {
            name: "fetchPosts",
            hit_statements: 0,
            total_statements: 2,
            coverage_pct: 0,
          },
          {
            name: "fetchUser",
            hit_statements: 2,
            total_statements: 2,
            coverage_pct: 100,
          },
        ]);
      } finally {
        closeDb(db);
      }
    });

    it("ignores TN/FN/FNDA/BRDA/LF/LH and supports CRLF + comments + blank lines", () => {
      const db = lcovDb();
      try {
        const lcov = [
          "# header comment",
          "TN:test-suite",
          "",
          "SF:/repo/src/api/client.ts",
          "FN:5,fetchUser",
          "FNDA:1,fetchUser",
          "FNF:1",
          "FNH:1",
          "DA:6,1",
          "BRDA:6,0,0,1",
          "BRF:1",
          "BRH:1",
          "LF:1",
          "LH:1",
          "end_of_record",
        ].join("\r\n");
        const result = ingestLcov({
          db,
          projectRoot: PROJECT_ROOT,
          sourcePath: "/x",
          payload: lcov,
        });
        expect(result.ingested.symbols).toBe(1);
      } finally {
        closeDb(db);
      }
    });

    it("counts an out-of-root SF: path as skipped.outside_root and never reads it", () => {
      const db = lcovDb();
      try {
        const readSpy = spyOn(fs, "readFileSync");
        try {
          const result = ingestLcov({
            db,
            projectRoot: PROJECT_ROOT,
            sourcePath: "/repo/lcov.info",
            payload: [
              "SF:/etc/passwd",
              "DA:1,1",
              "end_of_record",
              "SF:/repo/src/api/client.ts",
              "DA:6,3",
              "end_of_record",
              "",
            ].join("\n"),
          });
          expect(readSpy.mock.calls.length).toBe(0);
          expect(result.skipped.outside_root).toBe(1);
          expect(result.ingested.files).toBe(1);
        } finally {
          readSpy.mockRestore();
        }
      } finally {
        closeDb(db);
      }
    });

    it("DA: outside SF: block throws (malformed)", () => {
      const db = lcovDb();
      try {
        expect(() =>
          ingestLcov({
            db,
            projectRoot: PROJECT_ROOT,
            sourcePath: "/x",
            payload: "DA:1,1\n",
          }),
        ).toThrow(/DA: record outside SF: block/);
      } finally {
        closeDb(db);
      }
    });

    it("DA: with optional checksum (third comma-field) is parsed", () => {
      const db = lcovDb();
      try {
        const result = ingestLcov({
          db,
          projectRoot: PROJECT_ROOT,
          sourcePath: "/x",
          payload: [
            "SF:/repo/src/api/client.ts",
            "DA:6,3,abc1234checksum",
            "end_of_record",
          ].join("\n"),
        });
        expect(result.ingested.symbols).toBe(1);
      } finally {
        closeDb(db);
      }
    });
  });

  describe("ingestV8", () => {
    function makeTempProject(source: string): { root: string; url: string } {
      const root = tempDir("codemap-v8-");
      mkdirSync(join(root, "src"), { recursive: true });
      const absSrcPath = join(root, "src", "a.ts");
      writeFileSync(absSrcPath, source, "utf-8");
      return { root, url: pathToFileURL(absSrcPath).toString() };
    }

    it("maps V8 byte-offset ranges to per-line hits and aggregates per symbol", () => {
      const source = [
        "function outer() {",
        "  function inner() { return 1; }",
        "  inner();",
        "}",
      ].join("\n");
      const { root, url } = makeTempProject(source);

      const db = setupDb();
      try {
        insertFile(db, { ...indexedFile("src/a.ts"), language: "ts" });
        insertSymbols(db, [
          fnSym("src/a.ts", "outer", 1, 4),
          fnSym("src/a.ts", "inner", 2, 2),
        ]);

        const scripts: V8ScriptCoverage[] = [
          {
            scriptId: "1",
            url,
            functions: [
              {
                functionName: "outer",
                isBlockCoverage: true,
                ranges: [
                  { startOffset: 0, endOffset: source.length, count: 2 },
                  {
                    startOffset: source.indexOf("function inner"),
                    endOffset: source.indexOf("}", source.indexOf("inner")),
                    count: 0,
                  },
                ],
              },
            ],
          },
        ];

        const result = ingestV8({
          db,
          projectRoot: root,
          scripts,
          sourcePath: join(root, ".cov"),
        });
        expect(result.format).toBe("v8");
        expect(result.ingested.symbols).toBe(2);

        const rows = db
          .query(
            "SELECT name, hit_statements, total_statements FROM coverage ORDER BY name",
          )
          .all() as Array<{
          name: string;
          hit_statements: number;
          total_statements: number;
        }>;
        const inner = rows.find((r) => r.name === "inner")!;
        const outer = rows.find((r) => r.name === "outer")!;
        expect(inner.hit_statements).toBe(0);
        expect(inner.total_statements).toBeGreaterThan(0);
        expect(outer.hit_statements).toBe(outer.total_statements);
      } finally {
        closeDb(db);
      }
    });

    it("clamps a range that runs past the end of the file", () => {
      const source = ["function outer() {", "  return 1;", "}", ""].join("\n");
      const { root, url } = makeTempProject(source);

      const db = setupDb();
      try {
        insertFile(db, { ...indexedFile("src/a.ts"), language: "ts" });
        insertSymbols(db, [fnSym("src/a.ts", "outer", 1, 3)]);

        const scripts: V8ScriptCoverage[] = [
          {
            scriptId: "1",
            url,
            functions: [
              {
                functionName: "outer",
                isBlockCoverage: true,
                ranges: [
                  { startOffset: 0, endOffset: source.length + 30, count: 1 },
                ],
              },
            ],
          },
        ];

        ingestV8({
          db,
          projectRoot: root,
          scripts,
          sourcePath: join(root, ".cov"),
        });

        const rows = db
          .query(
            "SELECT name, hit_statements, total_statements FROM coverage ORDER BY name",
          )
          .all() as Array<{
          name: string;
          hit_statements: number;
          total_statements: number;
        }>;
        expect(rows).toEqual([
          { name: "outer", hit_statements: 3, total_statements: 3 },
        ]);
      } finally {
        closeDb(db);
      }
    });

    it("innermost-wins across separate FunctionCoverage entries (inner before outer)", () => {
      const source = [
        "function outer() {",
        "  function inner() { return 1; }",
        "  inner();",
        "}",
      ].join("\n");
      const { root, url } = makeTempProject(source);
      const innerStart = source.indexOf("function inner");
      const innerEnd = source.indexOf("}", source.indexOf("inner"));

      const db = setupDb();
      try {
        insertFile(db, { ...indexedFile("src/a.ts"), language: "ts" });
        insertSymbols(db, [
          fnSym("src/a.ts", "outer", 1, 4),
          fnSym("src/a.ts", "inner", 2, 2),
        ]);

        const scripts: V8ScriptCoverage[] = [
          {
            scriptId: "1",
            url,
            functions: [
              {
                functionName: "inner",
                isBlockCoverage: true,
                ranges: [
                  { startOffset: innerStart, endOffset: innerEnd, count: 0 },
                ],
              },
              {
                functionName: "outer",
                isBlockCoverage: true,
                ranges: [
                  { startOffset: 0, endOffset: source.length, count: 2 },
                ],
              },
            ],
          },
        ];

        const result = ingestV8({
          db,
          projectRoot: root,
          scripts,
          sourcePath: join(root, ".cov"),
        });
        expect(result.ingested.symbols).toBe(2);

        const rows = db
          .query("SELECT name, hit_statements FROM coverage ORDER BY name")
          .all() as Array<{ name: string; hit_statements: number }>;
        expect(rows.find((r) => r.name === "inner")!.hit_statements).toBe(0);
      } finally {
        closeDb(db);
      }
    });

    it("skips scripts whose url isn't a file:// URL (Node internals, eval)", () => {
      const db = setupDb();
      try {
        const result = ingestV8({
          db,
          projectRoot: "/repo",
          sourcePath: "/cov",
          scripts: [
            {
              scriptId: "1",
              url: "node:internal/process/task_queues",
              functions: [
                {
                  functionName: "x",
                  isBlockCoverage: false,
                  ranges: [{ startOffset: 0, endOffset: 10, count: 1 }],
                },
              ],
            },
            {
              scriptId: "2",
              url: "evalmachine.<anonymous>",
              functions: [],
            },
          ],
        });
        expect(result.ingested).toEqual({ symbols: 0, files: 0 });
      } finally {
        closeDb(db);
      }
    });

    it("skips a script url outside the project root without reading it (#397)", () => {
      const { root } = makeTempProject("function a() {}\n");
      const outside = createOutsidePayload(
        root,
        "secret.js",
        "SECRET SCRIPT SOURCE — must never be opened\n",
      );
      const db = setupDb();
      const readSpy = spyOn(fs, "readFileSync");
      try {
        insertFile(db, { ...indexedFile("src/a.ts"), language: "js" });
        insertSymbols(db, [fnSym("src/a.ts", "a", 1, 1)]);
        const result = ingestV8({
          db,
          projectRoot: root,
          sourcePath: join(root, ".cov"),
          scripts: [
            {
              scriptId: "1",
              url: pathToFileURL(outside.absPath).toString(),
              functions: [
                {
                  functionName: "leak",
                  isBlockCoverage: false,
                  ranges: [{ startOffset: 0, endOffset: 10, count: 1 }],
                },
              ],
            },
          ],
        });
        expect(readSpy.mock.calls.length).toBe(0);
        expect(result.ingested).toEqual({ symbols: 0, files: 0 });
        expect(result.skipped.outside_root).toBe(1);
        expect(result.skipped.unmatched_files).toBe(1);
      } finally {
        readSpy.mockRestore();
        closeDb(db);
        rmSync(outside.dir, { recursive: true, force: true });
      }
    });

    it.skipIf(!canCreateSymlinks())(
      "skips an in-root script path that is a symlink out of the root (#397)",
      () => {
        const { root } = makeTempProject("function a() {}\n");
        const outside = createOutsidePayload(
          root,
          "secret.js",
          "SECRET SCRIPT SOURCE — must never be opened\n",
        );
        const link = linkOutside(
          root,
          join("src", "linked.js"),
          outside.absPath,
        );
        const db = setupDb();
        const readSpy = spyOn(fs, "readFileSync");
        try {
          insertFile(db, { ...indexedFile("src/linked.js"), language: "js" });
          const result = ingestV8({
            db,
            projectRoot: root,
            sourcePath: join(root, ".cov"),
            scripts: [
              {
                scriptId: "1",
                url: pathToFileURL(link).toString(),
                functions: [
                  {
                    functionName: "leak",
                    isBlockCoverage: false,
                    ranges: [{ startOffset: 0, endOffset: 10, count: 1 }],
                  },
                ],
              },
            ],
          });
          expect(readSpy.mock.calls.length).toBe(0);
          expect(result.ingested).toEqual({ symbols: 0, files: 0 });
          expect(result.skipped.outside_root).toBe(1);
        } finally {
          readSpy.mockRestore();
          closeDb(db);
          rmSync(outside.dir, { recursive: true, force: true });
        }
      },
    );

    it("ingests an in-root script url and reports outside_root: 0 (#397)", () => {
      const source = "function a() { return 1; }\n";
      const { root, url } = makeTempProject(source);

      const db = setupDb();
      try {
        insertFile(db, { ...indexedFile("src/a.ts"), language: "ts" });
        insertSymbols(db, [fnSym("src/a.ts", "a", 1, 1)]);

        const result = ingestV8({
          db,
          projectRoot: root,
          sourcePath: join(root, ".cov"),
          scripts: [
            {
              scriptId: "1",
              url,
              functions: [
                {
                  functionName: "a",
                  isBlockCoverage: false,
                  ranges: [
                    { startOffset: 0, endOffset: source.length, count: 1 },
                  ],
                },
              ],
            },
          ],
        });
        expect(result.ingested).toEqual({ symbols: 1, files: 1 });
        expect(result.skipped.outside_root).toBe(0);
      } finally {
        closeDb(db);
      }
    });

    it("merges duplicate URL scripts (same file ingested by multiple V8 dumps)", () => {
      const source = "function a() { return 1; }\n";
      const { root, url } = makeTempProject(source);

      const db = setupDb();
      try {
        insertFile(db, { ...indexedFile("src/a.ts"), language: "ts" });
        insertSymbols(db, [fnSym("src/a.ts", "a", 1, 1)]);

        const dup: V8ScriptCoverage = {
          scriptId: "x",
          url,
          functions: [
            {
              functionName: "a",
              isBlockCoverage: false,
              ranges: [{ startOffset: 0, endOffset: source.length, count: 5 }],
            },
          ],
        };
        const result = ingestV8({
          db,
          projectRoot: root,
          sourcePath: join(root, ".cov"),
          scripts: [dup, dup, dup],
        });
        expect(result.ingested.files).toBe(1);
      } finally {
        closeDb(db);
      }
    });

    it("merges duplicate-URL scripts via Math.max (multi-process must not zero out another process's hit)", () => {
      const source = "function a() { return 1; }\n";
      const { root, url } = makeTempProject(source);

      const db = setupDb();
      try {
        insertFile(db, { ...indexedFile("src/a.ts"), language: "ts" });
        insertSymbols(db, [fnSym("src/a.ts", "a", 1, 1)]);

        const hot: V8ScriptCoverage = {
          scriptId: "1",
          url,
          functions: [
            {
              functionName: "a",
              isBlockCoverage: false,
              ranges: [{ startOffset: 0, endOffset: source.length, count: 7 }],
            },
          ],
        };
        const cold: V8ScriptCoverage = {
          scriptId: "2",
          url,
          functions: [
            {
              functionName: "a",
              isBlockCoverage: false,
              ranges: [{ startOffset: 0, endOffset: source.length, count: 0 }],
            },
          ],
        };

        const result = ingestV8({
          db,
          projectRoot: root,
          sourcePath: join(root, ".cov"),
          scripts: [hot, cold],
        });
        expect(result.ingested.files).toBe(1);

        const row = db
          .query(
            "SELECT hit_statements, total_statements FROM coverage WHERE name = 'a'",
          )
          .get() as { hit_statements: number; total_statements: number };
        expect(row.hit_statements).toBe(row.total_statements);
        expect(row.hit_statements).toBeGreaterThan(0);
      } finally {
        closeDb(db);
      }
    });
  });
});
