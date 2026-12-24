import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  createOutsidePayload,
  linkOutside,
} from "../test-helpers/outside-payload";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";
import { canCreateSymlinks } from "../test/symlink-capable";

installCodemapTestTeardown();

import { resolveCodemapConfig } from "../config";
import {
  closeDb,
  createIndexes,
  createTables,
  insertFile,
  insertSymbols,
} from "../db";
import { initCodemap } from "../runtime";
import { openCodemapDatabase } from "../sqlite-db";
import {
  resolveCoverageArtifact,
  resolveV8CoverageDirectory,
  runIngestCoverageOnDb,
} from "./ingest-coverage-run";

let projectRoot: string;

beforeEach(() => {
  projectRoot = mkdtempSync(join(tmpdir(), "ingest-coverage-run-"));
  initCodemap(resolveCodemapConfig(projectRoot, undefined));
});

afterEach(() => {
  rmSync(projectRoot, { recursive: true, force: true });
});

describe("resolveCoverageArtifact", () => {
  it("resolves istanbul file by extension", () => {
    const file = join(projectRoot, "coverage-final.json");
    writeFileSync(file, "{}");
    expect(resolveCoverageArtifact(file, projectRoot)).toEqual({
      format: "istanbul",
      absPath: file,
    });
  });

  it("errors when directory holds both istanbul and lcov", () => {
    const dir = join(projectRoot, "coverage");
    mkdirSync(dir);
    writeFileSync(join(dir, "coverage-final.json"), "{}");
    writeFileSync(join(dir, "lcov.info"), "TN:\n");
    expect(() => resolveCoverageArtifact(dir, projectRoot)).toThrow(
      /both coverage-final\.json and lcov\.info/,
    );
  });

  it("errors when path not found", () => {
    expect(() =>
      resolveCoverageArtifact("missing/coverage-final.json", projectRoot),
    ).toThrow(/path not found/);
  });

  it("resolves lcov file by extension", () => {
    const file = join(projectRoot, "lcov.info");
    writeFileSync(file, "TN:\n");
    expect(resolveCoverageArtifact(file, projectRoot)).toEqual({
      format: "lcov",
      absPath: file,
    });
  });

  it("resolves directory with lcov only", () => {
    const dir = join(projectRoot, "cov");
    mkdirSync(dir);
    writeFileSync(join(dir, "lcov.info"), "TN:\n");
    expect(resolveCoverageArtifact(dir, projectRoot)).toEqual({
      format: "lcov",
      absPath: join(dir, "lcov.info"),
    });
  });

  it("errors when directory has neither artifact", () => {
    const dir = join(projectRoot, "empty");
    mkdirSync(dir);
    expect(() => resolveCoverageArtifact(dir, projectRoot)).toThrow(
      /contains neither/,
    );
  });

  it("resolves directory with istanbul only", () => {
    const dir = join(projectRoot, "cov-istanbul");
    mkdirSync(dir);
    const file = join(dir, "coverage-final.json");
    writeFileSync(file, "{}");
    expect(resolveCoverageArtifact(dir, projectRoot)).toEqual({
      format: "istanbul",
      absPath: file,
    });
  });

  it("errors on undetectable file extension", () => {
    const file = join(projectRoot, "coverage.txt");
    writeFileSync(file, "data");
    expect(() => resolveCoverageArtifact(file, projectRoot)).toThrow(
      /cannot auto-detect format/,
    );
  });
});

describe("resolveV8CoverageDirectory", () => {
  it("errors when path not found", () => {
    expect(() =>
      resolveV8CoverageDirectory("missing-dir", projectRoot),
    ).toThrow(/path not found/);
  });

  it("errors when path is a file", () => {
    const file = join(projectRoot, "coverage-1.json");
    writeFileSync(file, "{}");
    expect(() => resolveV8CoverageDirectory(file, projectRoot)).toThrow(
      /expected a directory/,
    );
  });

  it("errors when directory has no coverage-*.json files", () => {
    const dir = join(projectRoot, "v8-empty");
    mkdirSync(dir);
    expect(() => resolveV8CoverageDirectory(dir, projectRoot)).toThrow(
      /no coverage-\*\.json/,
    );
  });

  it("returns json files from a v8 directory", () => {
    const dir = join(projectRoot, "v8");
    mkdirSync(dir);
    const file = join(dir, "coverage-123.json");
    writeFileSync(file, "{}");
    expect(resolveV8CoverageDirectory(dir, projectRoot)).toEqual({
      absDir: dir,
      jsonFiles: [file],
    });
  });
});

describe("runIngestCoverageOnDb", () => {
  it("ingests istanbul artifact into coverage table", async () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createTables(db);
      createIndexes(db);
      insertFile(db, {
        path: "src/lib/cache.ts",
        content_hash: "h1",
        size: 1,
        line_count: 100,
        language: "typescript",
        last_modified: 0,
        indexed_at: 0,
      });
      insertSymbols(db, [
        {
          file_path: "src/lib/cache.ts",
          name: "get",
          kind: "function",
          line_start: 9,
          line_end: 15,
          body_line_count: 7,
          signature: "get(): void",
          is_exported: 1,
          is_default_export: 0,
          members: null,
          doc_comment: null,
          value: null,
          parent_name: null,
          visibility: null,
        },
      ]);

      const coverageDir = join(projectRoot, "coverage");
      mkdirSync(coverageDir);
      const artifact = join(coverageDir, "coverage-final.json");
      writeFileSync(
        artifact,
        JSON.stringify({
          [`${projectRoot}/src/lib/cache.ts`]: {
            path: `${projectRoot}/src/lib/cache.ts`,
            statementMap: {
              "0": {
                start: { line: 10, column: 0 },
                end: { line: 10, column: 1 },
              },
            },
            s: { "0": 1 },
          },
        }),
      );

      const outcome = await runIngestCoverageOnDb(db, {
        projectRoot,
        path: "coverage/coverage-final.json",
      });
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;
      expect(outcome.result.format).toBe("istanbul");
      expect(outcome.result.ingested.symbols).toBe(1);

      const rows = db.query("SELECT name FROM coverage").all() as Array<{
        name: string;
      }>;
      expect(rows.map((r) => r.name)).toEqual(["get"]);
    } finally {
      closeDb(db);
    }
  });

  it("says how to build the index when there is none yet", async () => {
    const db = openCodemapDatabase(":memory:");
    try {
      const artifact = join(projectRoot, "lcov.info");
      writeFileSync(
        artifact,
        "TN:\nSF:src/lib/cache.ts\nDA:1,1\nend_of_file\n",
      );
      const outcome = await runIngestCoverageOnDb(db, {
        projectRoot,
        path: "lcov.info",
      });
      expect(outcome.ok).toBe(false);
      if (outcome.ok) return;
      expect(outcome.error).toContain("there is no index");
      expect(outcome.error).toContain("Run `codemap` once");
    } finally {
      closeDb(db);
    }
  });

  it("ingests lcov artifact into coverage table", async () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createTables(db);
      createIndexes(db);
      insertFile(db, {
        path: "src/lib/cache.ts",
        content_hash: "h1",
        size: 1,
        line_count: 100,
        language: "typescript",
        last_modified: 0,
        indexed_at: 0,
      });
      insertSymbols(db, [
        {
          file_path: "src/lib/cache.ts",
          name: "get",
          kind: "function",
          line_start: 9,
          line_end: 15,
          body_line_count: 7,
          signature: "get(): void",
          is_exported: 1,
          is_default_export: 0,
          members: null,
          doc_comment: null,
          value: null,
          parent_name: null,
          visibility: null,
        },
      ]);

      const lcov = [
        "TN:",
        `SF:${projectRoot}/src/lib/cache.ts`,
        "DA:10,1",
        "end_of_record",
        "",
      ].join("\n");
      writeFileSync(join(projectRoot, "lcov.info"), lcov);

      const outcome = await runIngestCoverageOnDb(db, {
        projectRoot,
        path: "lcov.info",
      });
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;
      expect(outcome.result.format).toBe("lcov");
      expect(outcome.result.ingested.symbols).toBe(1);
    } finally {
      closeDb(db);
    }
  });

  it("ingests v8 runtime directory into coverage table", async () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createTables(db);
      createIndexes(db);
      insertFile(db, {
        path: "src/lib/cache.ts",
        content_hash: "h1",
        size: 1,
        line_count: 100,
        language: "typescript",
        last_modified: 0,
        indexed_at: 0,
      });
      insertSymbols(db, [
        {
          file_path: "src/lib/cache.ts",
          name: "get",
          kind: "function",
          line_start: 1,
          line_end: 3,
          body_line_count: 3,
          signature: "get(): void",
          is_exported: 1,
          is_default_export: 0,
          members: null,
          doc_comment: null,
          value: null,
          parent_name: null,
          visibility: null,
        },
      ]);

      const source = "export function get() {\n  return 1;\n}\n";
      mkdirSync(join(projectRoot, "src/lib"), { recursive: true });
      writeFileSync(join(projectRoot, "src/lib/cache.ts"), source);
      const url = pathToFileURL(
        join(projectRoot, "src/lib/cache.ts"),
      ).toString();
      const dir = join(projectRoot, "v8-runtime");
      mkdirSync(dir);
      writeFileSync(
        join(dir, "coverage-1.json"),
        JSON.stringify({
          result: [
            {
              scriptId: "1",
              url,
              functions: [
                {
                  functionName: "get",
                  isBlockCoverage: true,
                  ranges: [
                    { startOffset: 0, endOffset: source.length, count: 1 },
                  ],
                },
              ],
            },
          ],
        }),
      );

      const outcome = await runIngestCoverageOnDb(db, {
        projectRoot,
        path: "v8-runtime",
        runtime: true,
      });
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;
      expect(outcome.result.format).toBe("v8");
      expect(outcome.result.ingested.symbols).toBeGreaterThan(0);
      expect(outcome.result.skipped.outside_root).toBe(0);
    } finally {
      closeDb(db);
    }
  });

  it("returns ok:false when runtime json files have empty result", async () => {
    const db = openCodemapDatabase(":memory:");
    try {
      createTables(db);
      const dir = join(projectRoot, "v8-runtime");
      mkdirSync(dir);
      writeFileSync(
        join(dir, "coverage-1.json"),
        JSON.stringify({ result: [] }),
      );

      const outcome = await runIngestCoverageOnDb(db, {
        projectRoot,
        path: "v8-runtime",
        runtime: true,
      });
      expect(outcome.ok).toBe(false);
      if (outcome.ok) return;
      expect(outcome.error).toMatch(/contained no V8/);
    } finally {
      closeDb(db);
    }
  });
});

describe("runIngestCoverageOnDb — confineToRoot (#397)", () => {
  function seededDb() {
    const db = openCodemapDatabase(":memory:");
    createTables(db);
    createIndexes(db);
    insertFile(db, {
      path: "src/lib/cache.ts",
      content_hash: "h1",
      size: 1,
      line_count: 100,
      language: "typescript",
      last_modified: 0,
      indexed_at: 0,
    });
    insertSymbols(db, [
      {
        file_path: "src/lib/cache.ts",
        name: "get",
        kind: "function",
        line_start: 9,
        line_end: 15,
        body_line_count: 7,
        signature: "get(): void",
        is_exported: 1,
        is_default_export: 0,
        members: null,
        doc_comment: null,
        value: null,
        parent_name: null,
        visibility: null,
      },
    ]);
    return db;
  }

  function istanbulPayload(): string {
    return JSON.stringify({
      [`${projectRoot}/src/lib/cache.ts`]: {
        path: `${projectRoot}/src/lib/cache.ts`,
        statementMap: {
          "0": {
            start: { line: 10, column: 0 },
            end: { line: 10, column: 1 },
          },
        },
        s: { "0": 1 },
      },
    });
  }

  function coverageRows(db: ReturnType<typeof seededDb>): number {
    return (
      db.query<{ c: number }>("SELECT COUNT(*) AS c FROM coverage").get()?.c ??
      0
    );
  }

  it("refuses a ../ escape without reading the file", async () => {
    const outside = createOutsidePayload(
      projectRoot,
      "coverage-final.json",
      "SECRET COVERAGE BYTES — not json",
    );
    const db = seededDb();
    try {
      const outcome = await runIngestCoverageOnDb(db, {
        projectRoot,
        path: outside.escapePath,
        confineToRoot: true,
      });
      expect(outcome.ok).toBe(false);
      if (outcome.ok) return;
      expect(outcome.error).toMatch(/project root/);
      expect(outcome.error).not.toMatch(/not valid JSON/);
      expect(outcome.error).not.toContain("SECRET COVERAGE BYTES");
      expect(coverageRows(db)).toBe(0);
    } finally {
      closeDb(db);
      rmSync(outside.dir, { recursive: true, force: true });
    }
  });

  it("refuses an absolute path outside the project root", async () => {
    const outside = createOutsidePayload(
      projectRoot,
      "coverage-final.json",
      istanbulPayload(),
    );
    const db = seededDb();
    try {
      const outcome = await runIngestCoverageOnDb(db, {
        projectRoot,
        path: outside.absPath,
        confineToRoot: true,
      });
      expect(outcome.ok).toBe(false);
      if (outcome.ok) return;
      expect(outcome.error).toMatch(/project root/);
      expect(coverageRows(db)).toBe(0);
    } finally {
      closeDb(db);
      rmSync(outside.dir, { recursive: true, force: true });
    }
  });

  it.skipIf(!canCreateSymlinks())(
    "refuses a symlink artifact inside the root that points outside",
    async () => {
      const outside = createOutsidePayload(
        projectRoot,
        "coverage-final.json",
        istanbulPayload(),
      );
      const dir = join(projectRoot, "coverage");
      mkdirSync(dir);
      linkOutside(dir, "coverage-final.json", outside.absPath);
      const db = seededDb();
      try {
        const outcome = await runIngestCoverageOnDb(db, {
          projectRoot,
          path: "coverage/coverage-final.json",
          confineToRoot: true,
        });
        expect(outcome.ok).toBe(false);
        if (outcome.ok) return;
        expect(outcome.error).toMatch(/project root|symlink/i);
        expect(coverageRows(db)).toBe(0);
      } finally {
        closeDb(db);
        rmSync(outside.dir, { recursive: true, force: true });
      }
    },
  );

  it("refuses a runtime directory outside the root", async () => {
    const outside = createOutsidePayload(
      projectRoot,
      "coverage-1.json",
      JSON.stringify({ result: [] }),
    );
    const db = seededDb();
    try {
      const outcome = await runIngestCoverageOnDb(db, {
        projectRoot,
        path: outside.dir,
        runtime: true,
        confineToRoot: true,
      });
      expect(outcome.ok).toBe(false);
      if (outcome.ok) return;
      expect(outcome.error).toMatch(/project root/);
    } finally {
      closeDb(db);
      rmSync(outside.dir, { recursive: true, force: true });
    }
  });

  it.skipIf(!canCreateSymlinks())(
    "refuses a symlinked coverage-*.json inside a confined runtime directory",
    async () => {
      const outside = createOutsidePayload(
        projectRoot,
        "coverage-1.json",
        JSON.stringify({ result: [] }),
      );
      const dir = join(projectRoot, "v8-symlink");
      mkdirSync(dir);
      linkOutside(dir, "coverage-1.json", outside.absPath);
      const db = seededDb();
      try {
        const outcome = await runIngestCoverageOnDb(db, {
          projectRoot,
          path: "v8-symlink",
          runtime: true,
          confineToRoot: true,
        });
        expect(outcome.ok).toBe(false);
        if (outcome.ok) return;
        expect(outcome.error).toMatch(/project root|symlink/i);
      } finally {
        closeDb(db);
        rmSync(outside.dir, { recursive: true, force: true });
      }
    },
  );

  it("reads a confined artifact inside the root", async () => {
    const dir = join(projectRoot, "coverage");
    mkdirSync(dir);
    writeFileSync(join(dir, "coverage-final.json"), istanbulPayload());
    const db = seededDb();
    try {
      const outcome = await runIngestCoverageOnDb(db, {
        projectRoot,
        path: "coverage/coverage-final.json",
        confineToRoot: true,
      });
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;
      expect(outcome.result.ingested.symbols).toBe(1);
    } finally {
      closeDb(db);
    }
  });

  it("parse errors never echo file content", async () => {
    writeFileSync(
      join(projectRoot, "bad-coverage.json"),
      "SECRET COVERAGE BYTES — not json",
    );
    const db = seededDb();
    try {
      const outcome = await runIngestCoverageOnDb(db, {
        projectRoot,
        path: "bad-coverage.json",
        confineToRoot: true,
      });
      expect(outcome.ok).toBe(false);
      if (outcome.ok) return;
      expect(outcome.error).toMatch(/not valid JSON/);
      expect(outcome.error).toContain("bad-coverage.json");
      expect(outcome.error).not.toContain("SECRET COVERAGE BYTES");
    } finally {
      closeDb(db);
    }
  });

  it("runtime parse errors never echo file content", async () => {
    const dir = join(projectRoot, "v8-bad");
    mkdirSync(dir);
    writeFileSync(
      join(dir, "coverage-1.json"),
      "SECRET COVERAGE BYTES — not json",
    );
    const db = seededDb();
    try {
      const outcome = await runIngestCoverageOnDb(db, {
        projectRoot,
        path: "v8-bad",
        runtime: true,
        confineToRoot: true,
      });
      expect(outcome.ok).toBe(false);
      if (outcome.ok) return;
      expect(outcome.error).toMatch(/not valid JSON/);
      expect(outcome.error).not.toContain("SECRET COVERAGE BYTES");
    } finally {
      closeDb(db);
    }
  });

  it("never reads a V8 script url outside the root named by an in-root dump (#397)", async () => {
    const outside = createOutsidePayload(
      projectRoot,
      "secret.js",
      "SECRET SCRIPT SOURCE — must never be opened\n",
    );
    const dir = join(projectRoot, "v8-escape");
    mkdirSync(dir);
    writeFileSync(
      join(dir, "coverage-1.json"),
      JSON.stringify({
        result: [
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
      }),
    );
    const db = seededDb();
    const readSpy = spyOn(fs, "readFileSync");
    try {
      const outcome = await runIngestCoverageOnDb(db, {
        projectRoot,
        path: "v8-escape",
        runtime: true,
        confineToRoot: true,
      });
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;
      expect(readSpy.mock.calls.length).toBe(0);
      expect(outcome.result.skipped.outside_root).toBe(1);
      expect(outcome.result.ingested).toEqual({ symbols: 0, files: 0 });
      expect(coverageRows(db)).toBe(0);
    } finally {
      readSpy.mockRestore();
      closeDb(db);
      rmSync(outside.dir, { recursive: true, force: true });
    }
  });

  it("skips out-of-root V8 script urls on the CLI transport too (#397)", async () => {
    const outside = createOutsidePayload(
      projectRoot,
      "secret.js",
      "SECRET SCRIPT SOURCE — must never be opened\n",
    );
    const dir = join(projectRoot, "v8-escape-cli");
    mkdirSync(dir);
    writeFileSync(
      join(dir, "coverage-1.json"),
      JSON.stringify({
        result: [
          {
            scriptId: "1",
            url: pathToFileURL(outside.absPath).toString(),
            functions: [],
          },
        ],
      }),
    );
    const db = seededDb();
    const readSpy = spyOn(fs, "readFileSync");
    try {
      const outcome = await runIngestCoverageOnDb(db, {
        projectRoot,
        path: dir,
        runtime: true,
      });
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;
      expect(readSpy.mock.calls.length).toBe(0);
      expect(outcome.result.skipped.outside_root).toBe(1);
      expect(coverageRows(db)).toBe(0);
    } finally {
      readSpy.mockRestore();
      closeDb(db);
      rmSync(outside.dir, { recursive: true, force: true });
    }
  });

  it("without confineToRoot (CLI) still reads an outside artifact", async () => {
    const outside = createOutsidePayload(
      projectRoot,
      "coverage-final.json",
      istanbulPayload(),
    );
    const db = seededDb();
    try {
      const outcome = await runIngestCoverageOnDb(db, {
        projectRoot,
        path: outside.escapePath,
      });
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;
      expect(outcome.result.ingested.symbols).toBe(1);
    } finally {
      closeDb(db);
      rmSync(outside.dir, { recursive: true, force: true });
    }
  });
});
