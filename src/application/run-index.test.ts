import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";

installCodemapTestTeardown();

import { loadUserConfig, resolveCodemapConfig } from "../config";
import type { CodemapDatabase } from "../db";
import {
  adoptLegacyIngestedChurn,
  closeDb,
  createIndexes,
  createSchema,
  createTables,
  dropAll,
  getMeta,
  openDb,
  setMeta,
} from "../db";
import { hashContent } from "../hash";
import { configureResolver } from "../resolver";
import { getCodemapConfig, getProjectRoot, initCodemap } from "../runtime";
import { openCodemapDatabase } from "../sqlite-db";
import * as workerPool from "../worker-pool";
import { makeWorktreeReindex, runAuditFromRef } from "./audit-engine";
import * as bindingsEngine from "./bindings-engine";
import { upsertCoverageRows } from "./coverage-engine";
import { LegacyChurnRefusalError } from "./index-engine";
import { computeIndexFreshness } from "./index-freshness";
import { ingestChurnFromJsonFile } from "./ingest-churn-run";
import {
  formatBytes,
  formatDuration,
  formatIndexSummary,
  runCodemapIndex,
} from "./run-index";
import { handleValidate } from "./tool-handlers";
import { computeValidateRows } from "./validate-engine";

let projectRoot: string;

function fixtureEnv(): NodeJS.ProcessEnv {
  const e: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith("GIT_") || k.startsWith("HUSKY")) continue;
    e[k] = v;
  }
  e.GIT_AUTHOR_DATE = "2026-01-01T00:00:00Z";
  e.GIT_COMMITTER_DATE = "2026-01-01T00:00:00Z";
  return e;
}

function git(args: string[]): string {
  const r = spawnSync("git", args, { cwd: projectRoot, env: fixtureEnv() });
  if (r.status !== 0) {
    throw new Error(`git ${args.join(" ")}: ${r.stderr.toString().trim()}`);
  }
  return r.stdout.toString().trim();
}

function commitAll(message: string): string {
  git(["add", "."]);
  git(["commit", "-m", message, "--no-gpg-sign"]);
  return git(["rev-parse", "HEAD"]);
}

// Surrogate IDs differ across rebuilds. Compare reference and symbol locations.
function resolutionSnapshot(db: CodemapDatabase) {
  const symbol =
    "s.file_path AS symbol_file, s.name AS symbol_name, s.kind AS symbol_kind, s.line_start AS symbol_line, s.scope_local_id AS symbol_scope";
  return {
    bindings: db
      .query(
        `SELECT r.file_path, r.name, r.kind, r.line_start, r.column_start, r.column_end,
              r.scope_local_id, r.is_write, b.resolution_kind, b.is_external, ${symbol}
       FROM bindings b JOIN "references" r ON r.id = b.reference_id
       LEFT JOIN symbols s ON s.id = b.resolved_symbol_id
       ORDER BY 1, 4, 5, 6, 2, 3, 7, 8, 9, 10, 11, 12, 13, 14, 15`,
      )
      .all(),
    calls: db
      .query(
        `SELECT c.file_path, c.caller_name, c.caller_scope, c.callee_name, c.line_start,
              c.column_start, c.column_end, c.args_count, c.is_method_call,
              c.is_constructor_call, c.is_optional_chain, c.callee_resolution_kind,
              c.provenance, ${symbol}
       FROM calls c LEFT JOIN symbols s ON s.id = c.callee_symbol_id
       ORDER BY 1, 5, 6, 7, 2, 3, 4, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18`,
      )
      .all(),
    reExports: db
      .query("SELECT * FROM re_export_chains ORDER BY from_file, from_name")
      .all(),
  };
}

describe("runCodemapIndex", () => {
  const inheritedGitEnv = new Map<string, string>();

  beforeEach(() => {
    // Git hooks export an index path belonging to the outer checkout.
    for (const [key, value] of Object.entries(process.env)) {
      if (key.startsWith("GIT_") && value !== undefined) {
        inheritedGitEnv.set(key, value);
        delete process.env[key];
      }
    }
  });

  afterEach(() => {
    for (const [key, value] of inheritedGitEnv) process.env[key] = value;
    inheritedGitEnv.clear();
  });

  test("a first full index preserves Git discovery errors", async () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-run-index-"));
    const db = openCodemapDatabase(":memory:");
    try {
      const init = spawnSync("git", ["init", "--quiet"], { cwd: root });
      expect(init.status).toBe(0);
      writeFileSync(join(root, ".git", "index"), "");
      initCodemap(resolveCodemapConfig(root, {}));
      configureResolver(root, null);

      await expect(
        runCodemapIndex(db, { mode: "full", quiet: true }),
      ).rejects.toThrow(
        "git ls-files failed: fatal: .git/index: index file smaller than expected",
      );
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a reconcile failure does not mask the error that ended the run", async () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-run-index-reconcile-"));
    const db = openCodemapDatabase(":memory:");
    const errors: string[] = [];
    const spy = spyOn(console, "error").mockImplementation((...args) => {
      errors.push(args.map(String).join(" "));
    });
    try {
      const init = spawnSync("git", ["init", "--quiet"], { cwd: root });
      expect(init.status).toBe(0);
      writeFileSync(join(root, ".git", "index"), "");
      const config = resolveCodemapConfig(root, {
        rules: [{ kind: "banned-call", name: "no-eval", callee: "eval" }],
      });
      const rule = config.rules[0]!;
      // Bypass config validation so the `finally` reconcile fails too: its
      // duplicate name collides with the PRIMARY KEY.
      initCodemap({ ...config, rules: [rule, rule] });
      configureResolver(root, null);
      createSchema(db);

      await expect(
        runCodemapIndex(db, { mode: "full", quiet: true }),
      ).rejects.toThrow("git ls-files failed");
      expect(errors.join("\n")).toContain("[rules] reconcile failed");
    } finally {
      spy.mockRestore();
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("incremental on empty DB creates schema first (no missing meta table)", async () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-run-index-"));
    writeFileSync(join(root, "package.json"), "{}");
    initCodemap(resolveCodemapConfig(root, {}));
    configureResolver(root, null);

    const db = openCodemapDatabase(":memory:");
    try {
      await expect(
        runCodemapIndex(db, { mode: "incremental", quiet: true }),
      ).resolves.toBeDefined();
      expect(db.query("SELECT path FROM files").all()).toEqual([
        { path: "package.json" },
      ]);
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("ingest-churn refuses an older v41 index and preserves indexed files", async () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-old-churn-index-"));
    try {
      writeFileSync(join(root, "source.ts"), "export const value = 1;");
      writeFileSync(join(root, "churn.json"), "[]");
      initCodemap(resolveCodemapConfig(root, {}));
      configureResolver(root, null);
      const db = openDb();
      try {
        await runCodemapIndex(db, { mode: "full", quiet: true });
        db.run("ALTER TABLE import_specifiers DROP COLUMN imported_column");
        db.run("ALTER TABLE import_specifiers DROP COLUMN imported_line");

        const ingest = Bun.spawnSync([
          process.execPath,
          "src/index.ts",
          "--root",
          root,
          "ingest-churn",
          "churn.json",
          "--json",
        ]);
        expect(ingest.exitCode).toBe(1);
        expect(
          db.query("SELECT path FROM files WHERE path = 'source.ts'").all(),
        ).toEqual([{ path: "source.ts" }]);
        expect(ingest.stderr.toString()).toContain(
          "index is from an older build",
        );
      } finally {
        closeDb(db);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("the CLI ingest-churn command writes the preserved set", async () => {
    // MCP (`handleIngestChurn`) and HTTP share this contract; the CLI must pass
    // `manual: true` too, or a rebuild would silently drop what it imported.
    const root = mkdtempSync(join(tmpdir(), "codemap-cli-ingest-churn-"));
    try {
      writeFileSync(join(root, "source.ts"), "export const value = 1;");
      writeFileSync(
        join(root, "churn.json"),
        JSON.stringify([
          {
            file_path: "source.ts",
            commit_count: 5,
            weighted_commits: 4,
            lines_added: 1,
            lines_removed: 0,
            last_commit_at: null,
            churn_trend: null,
            computed_at: "2026-06-10T00:00:00Z",
          },
        ]),
      );
      initCodemap(resolveCodemapConfig(root, {}));
      configureResolver(root, null);
      const db = openDb();
      try {
        await runCodemapIndex(db, { mode: "full", quiet: true });
      } finally {
        closeDb(db);
      }

      const ingest = Bun.spawnSync([
        process.execPath,
        "src/index.ts",
        "--root",
        root,
        "ingest-churn",
        "churn.json",
        "--json",
      ]);
      expect(ingest.exitCode, ingest.stderr.toString()).toBe(0);
      expect(JSON.parse(ingest.stdout.toString())).toMatchObject({
        ingested: 1,
        preserved_unindexed: 0,
        skipped_unindexed: 0,
        shadowed: 0,
      });

      const after = openDb();
      try {
        expect(
          after
            .query("SELECT file_path, commit_count FROM file_churn_ingest")
            .all(),
        ).toEqual([{ file_path: "source.ts", commit_count: 5 }]);
        expect(
          after
            .query(
              "SELECT source FROM file_churn WHERE file_path = 'source.ts'",
            )
            .get(),
        ).toEqual({ source: "manual" });
      } finally {
        closeDb(after);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test.each([
    { mode: "--full", args: ["--full"] },
    { mode: "--files", args: ["--files", "b.ts"] },
  ])("rebuilds an on-disk older v41 index via $mode", ({ args }) => {
    const root = mkdtempSync(join(tmpdir(), "codemap-old-v41-"));
    try {
      writeFileSync(join(root, "a.ts"), "export const a = 1;");
      writeFileSync(
        join(root, "b.ts"),
        'import { a as alias } from "./a"; export { alias };',
      );
      initCodemap(resolveCodemapConfig(root, {}));
      const legacy = openDb();
      try {
        legacy.run(`
            CREATE TABLE IF NOT EXISTS import_specifiers (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              file_path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE,
              import_id INTEGER REFERENCES imports(id) ON DELETE CASCADE,
              source TEXT NOT NULL,
              line INTEGER NOT NULL,
              column_start INTEGER NOT NULL,
              column_end INTEGER NOT NULL,
              imported_name TEXT NOT NULL,
              local_name TEXT NOT NULL,
              kind TEXT NOT NULL CHECK (kind IN ('named','default','namespace','side-effect')),
              is_type_only INTEGER NOT NULL DEFAULT 0
            ) STRICT;
          `);
        createTables(legacy);
        createIndexes(legacy);
        setMeta(legacy, "schema_version", "41");
      } finally {
        closeDb(legacy);
      }

      const result = Bun.spawnSync([
        process.execPath,
        "src/index.ts",
        "--root",
        root,
        ...args,
      ]);
      expect(result.exitCode, result.stderr.toString()).toBe(0);

      const rebuilt = openDb();
      try {
        expect(getMeta(rebuilt, "schema_version")).toBe("41");
        expect(
          rebuilt.query("SELECT path FROM files ORDER BY path").all(),
        ).toEqual([{ path: "a.ts" }, { path: "b.ts" }]);
        expect(
          rebuilt
            .query(
              "SELECT imported_line, imported_column FROM import_specifiers WHERE file_path = 'b.ts' AND local_name = 'alias'",
            )
            .all(),
        ).toEqual([{ imported_line: 1, imported_column: 9 }]);
      } finally {
        closeDb(rebuilt);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("rebuilds an older v41 index once and keeps explicit file targets", async () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-old-targeted-index-"));
    try {
      mkdirSync(join(root, "src"));
      writeFileSync(join(root, "notes.txt"), "Project notes");
      writeFileSync(join(root, "src/a.ts"), "export const a = 1;");
      writeFileSync(join(root, "src/b.ts"), 'export { a } from "./a";');
      initCodemap(resolveCodemapConfig(root, { include: ["src/**/*.ts"] }));
      configureResolver(root, null);
      const db = openCodemapDatabase(":memory:");
      try {
        createSchema(db);
        db.run("ALTER TABLE import_specifiers DROP COLUMN imported_line");
        const run = spyOn(db, "run");
        const result = await runCodemapIndex(db, {
          mode: "files",
          files: ["notes.txt", "./src/b.ts", "missing.txt"],
          quiet: true,
        });
        expect(result.mode).toBe("full");
        expect(
          run.mock.calls.filter(([sql]) =>
            sql.includes("DROP TABLE IF EXISTS files;"),
          ),
        ).toHaveLength(1);
        expect(db.query("SELECT path FROM files ORDER BY path").all()).toEqual([
          { path: "notes.txt" },
          { path: "src/a.ts" },
          { path: "src/b.ts" },
        ]);
        expect(result.indexed).toBe(3);
        expect(
          (
            await runCodemapIndex(db, {
              mode: "files",
              files: ["src/b.ts"],
              quiet: true,
            })
          ).mode,
        ).toBe("files");
        expect(
          run.mock.calls.filter(([sql]) =>
            sql.includes("DROP TABLE IF EXISTS files;"),
          ),
        ).toHaveLength(1);
      } finally {
        closeDb(db);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  describe("incremental git repo", () => {
    beforeEach(() => {
      projectRoot = mkdtempSync(join(tmpdir(), "codemap-run-index-git-"));
      git(["init", "-q", "-b", "main"]);
      git(["config", "user.email", "t@example.com"]);
      git(["config", "user.name", "T"]);
      git(["config", "commit.gpgsign", "false"]);
      initCodemap(resolveCodemapConfig(projectRoot, undefined));
      configureResolver(projectRoot, null);
    });

    afterEach(() => {
      rmSync(projectRoot, { recursive: true, force: true });
    });

    test("full indexing with an explicit commit honors Git ignores, negations, and tracked files", async () => {
      mkdirSync(join(projectRoot, "generated"));
      writeFileSync(join(projectRoot, "tracked.ts"), "export const x = 1;");
      const commit = commitAll("add tracked source");
      writeFileSync(
        join(projectRoot, ".gitignore"),
        "tracked.ts\ngenerated/*\n!generated/keep.ts\n",
      );
      writeFileSync(
        join(projectRoot, "generated/keep.ts"),
        "export const y = 1;",
      );
      writeFileSync(
        join(projectRoot, "generated/dead.ts"),
        "export function dead() {}",
      );

      const db = openDb();
      try {
        await runCodemapIndex(db, { mode: "full", quiet: true, commit });
        expect(db.query("SELECT path FROM files ORDER BY path").all()).toEqual([
          { path: "generated/keep.ts" },
          { path: "tracked.ts" },
        ]);
      } finally {
        closeDb(db);
      }
    });

    test("a Git-ignored secret is absent from full-text search", async () => {
      initCodemap(resolveCodemapConfig(projectRoot, { fts5: true }));
      writeFileSync(join(projectRoot, ".gitignore"), "secrets.json\n");
      writeFileSync(
        join(projectRoot, "secrets.json"),
        '{"token":"mocksecrettoken"}',
      );
      writeFileSync(
        join(projectRoot, "package.json"),
        '{"name":"publictoken"}',
      );

      const db = openDb();
      try {
        await runCodemapIndex(db, { mode: "full", quiet: true });
        const search = db.query(
          "SELECT file_path AS path FROM source_fts WHERE source_fts MATCH ?",
        );
        expect(search.all("publictoken")).toEqual([{ path: "package.json" }]);
        expect(search.all("mocksecrettoken")).toEqual([]);
      } finally {
        closeDb(db);
      }
    });

    test.each(["full", "incremental"] as const)(
      "%s indexing purges a file that became Git-ignored",
      async (mode) => {
        initCodemap(resolveCodemapConfig(projectRoot, { fts5: true }));
        writeFileSync(join(projectRoot, "package.json"), "{}");
        commitAll("add package");
        writeFileSync(
          join(projectRoot, "secrets.json"),
          '{"token":"mocksecrettoken"}',
        );

        const db = openDb();
        try {
          await runCodemapIndex(db, { mode: "full", quiet: true });
          const search = () =>
            db
              .query(
                "SELECT file_path AS path FROM source_fts WHERE source_fts MATCH 'mocksecrettoken'",
              )
              .all();
          expect(search()).toEqual([{ path: "secrets.json" }]);
          writeFileSync(join(projectRoot, ".gitignore"), "secrets.json\n");
          if (mode === "incremental") {
            expect(
              computeIndexFreshness(db, { include_disk_drift: true })
                .disk_ahead_of_index,
            ).toBe(true);
          }

          expect((await runCodemapIndex(db, { mode, quiet: true })).mode).toBe(
            mode,
          );
          expect(db.query("SELECT path FROM files").all()).toEqual([
            { path: "package.json" },
          ]);
          expect(search()).toEqual([]);
          expect(computeValidateRows(db, projectRoot, [])).toEqual([]);
          expect(
            computeIndexFreshness(db, { include_disk_drift: true })
              .disk_ahead_of_index,
          ).toBe(false);
        } finally {
          closeDb(db);
        }
      },
    );

    test("cold audit --base keeps the live runtime while indexing the ignored cache", async () => {
      writeFileSync(join(projectRoot, ".gitignore"), ".codemap/audit-cache/\n");
      writeFileSync(join(projectRoot, "base.ts"), "export const x = 1;");
      writeFileSync(
        join(projectRoot, "consumer.ts"),
        'import { x } from "./base"; export const result = x;',
      );
      const base = commitAll("add base source");
      git(["rm", "base.ts", "consumer.ts"]);
      commitAll("delete base source");

      const db = openDb();
      try {
        await runCodemapIndex(db, { mode: "full", quiet: true });
        const liveConfig = getCodemapConfig();
        // A second request during the reindex must see the live project:
        // base.ts exists only in the extracted base snapshot.
        const liveValidate = await handleValidate({ paths: ["base.ts"] });
        expect(liveValidate).toEqual({
          ok: true,
          format: "json",
          payload: [],
        });
        const parsing = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        const parseFiles = workerPool.parseFilesParallel;
        const spy = spyOn(workerPool, "parseFilesParallel").mockImplementation(
          async (...args) => {
            parsing.resolve();
            await resume.promise;
            return parseFiles(...args);
          },
        );
        const pendingAudit = runAuditFromRef({
          db,
          ref: base,
          projectRoot,
          reindex: makeWorktreeReindex(),
        });
        try {
          await Promise.race([parsing.promise, pendingAudit]);
          expect(spy).toHaveBeenCalled();
          expect(getProjectRoot()).toBe(liveConfig.root);
          expect(getCodemapConfig()).toBe(liveConfig);
          expect(await handleValidate({ paths: ["base.ts"] })).toEqual(
            liveValidate,
          );
        } finally {
          resume.resolve();
          spy.mockRestore();
          await pendingAudit.catch(() => {});
        }
        const audit = await pendingAudit;
        expect(audit).toMatchObject({
          deltas: {
            files: { removed: [{ path: "base.ts" }, { path: "consumer.ts" }] },
            dependencies: {
              removed: [{ from_path: "consumer.ts", to_path: "base.ts" }],
            },
          },
        });
      } finally {
        closeDb(db);
      }
    });

    test("incremental indexing skips new files under excluded directories", async () => {
      writeFileSync(join(projectRoot, "app.ts"), "export const app = 1;");
      commitAll("add app");
      const db = openDb();
      try {
        await runCodemapIndex(db, { mode: "full", quiet: true });
        mkdirSync(join(projectRoot, "dist"));
        writeFileSync(
          join(projectRoot, "dist", "new.ts"),
          "export const built = 1;",
        );
        await runCodemapIndex(db, { mode: "incremental", quiet: true });
        expect(db.query("SELECT path FROM files ORDER BY path").all()).toEqual([
          { path: "app.ts" },
        ]);
      } finally {
        closeDb(db);
      }
    });

    test.each(["untracked deletion", "commit then rename"] as const)(
      "incremental indexing removes stale rows after %s",
      async (scenario) => {
        const oldPath = "scratch.ts";
        const renamed = scenario === "commit then rename";
        git(["commit", "--allow-empty", "-m", "base"]);
        writeFileSync(
          join(projectRoot, oldPath),
          "export function scratch() {}",
        );

        const db = openDb();
        try {
          await runCodemapIndex(db, { mode: "full", quiet: true });
          const paths = db.query("SELECT path FROM files ORDER BY path");
          const symbols = db.query(
            "SELECT file_path FROM symbols WHERE name = 'scratch'",
          );
          expect(paths.all()).toEqual([{ path: oldPath }]);
          expect(symbols.all()).toEqual([{ file_path: oldPath }]);

          if (renamed) {
            git(["add", oldPath]);
            git(["commit", "-m", "add scratch"]);
            git(["mv", oldPath, "renamed.ts"]);
            git(["commit", "-m", "rename scratch"]);
          } else {
            rmSync(join(projectRoot, oldPath));
          }

          const freshnessBefore = computeIndexFreshness(db, {
            include_disk_drift: true,
          });
          expect(computeValidateRows(db, projectRoot, [])).toEqual([
            { path: oldPath, status: "missing" },
          ]);
          const result = await runCodemapIndex(db, {
            mode: "incremental",
            quiet: true,
          });
          expect(result.mode).toBe("incremental");
          expect(paths.all()).toEqual(renamed ? [{ path: "renamed.ts" }] : []);
          expect(symbols.all()).toEqual(
            renamed ? [{ file_path: "renamed.ts" }] : [],
          );
          expect(freshnessBefore).toMatchObject({
            disk_ahead_of_index: true,
            unindexed_change_count: renamed ? 2 : 1,
          });
          expect(computeValidateRows(db, projectRoot, [])).toEqual([]);
          expect(
            computeIndexFreshness(db, { include_disk_drift: true }),
          ).toMatchObject({
            disk_ahead_of_index: false,
            unindexed_change_count: 0,
          });
        } finally {
          closeDb(db);
        }
      },
    );

    test.each(["incremental", "files"] as const)(
      "%s preserves require resolution when the package main disappears",
      async (mode) => {
        mkdirSync(join(projectRoot, "pkg"));
        writeFileSync(
          join(projectRoot, "consumer.cjs"),
          'const pkg = require("./pkg"); void pkg;',
        );
        writeFileSync(
          join(projectRoot, "pkg/package.json"),
          '{"module":"./esm.js","main":"./cjs.cjs"}',
        );
        writeFileSync(
          join(projectRoot, "pkg/esm.js"),
          "export const value = 1;",
        );
        writeFileSync(join(projectRoot, "pkg/cjs.cjs"), "exports.value = 2;");
        commitAll("add CommonJS consumer and local package");

        const db = openDb();
        const importTarget = () =>
          db
            .query(
              "SELECT resolved_path FROM imports WHERE file_path = 'consumer.cjs'",
            )
            .get();
        const edges = () =>
          db
            .query(
              "SELECT to_path FROM dependencies WHERE from_path = 'consumer.cjs'",
            )
            .all();
        try {
          await runCodemapIndex(db, { mode: "full", quiet: true });
          expect(importTarget()).toEqual({ resolved_path: "pkg/cjs.cjs" });
          expect(edges()).toEqual([{ to_path: "pkg/cjs.cjs" }]);

          git(["rm", "pkg/cjs.cjs"]);
          const result = await runCodemapIndex(db, {
            mode,
            files: ["pkg/cjs.cjs"],
            quiet: true,
          });
          expect(result.mode).toBe(mode);
          const refreshed = { target: importTarget(), edges: edges() };

          configureResolver(projectRoot, null);
          await runCodemapIndex(db, { mode: "full", quiet: true });
          expect(importTarget()).toEqual({ resolved_path: null });
          expect(refreshed).toEqual({ target: importTarget(), edges: edges() });
        } finally {
          closeDb(db);
        }
      },
    );

    test("deletes and re-indexes in one incremental run when both change", async () => {
      mkdirSync(join(projectRoot, "src"), { recursive: true });
      writeFileSync(join(projectRoot, "src/a.ts"), "export const a = 1;\n");
      writeFileSync(join(projectRoot, "src/b.ts"), "export const b = 1;\n");
      const base = commitAll("add a and b");

      git(["rm", "src/a.ts"]);
      commitAll("delete a");
      const bSource = "export const b = 2;\n";
      writeFileSync(join(projectRoot, "src/b.ts"), bSource);

      const db = openDb();
      try {
        createTables(db);
        db.run(
          "INSERT INTO files (path, content_hash, size, line_count, language, last_modified, indexed_at) VALUES ('src/a.ts', 'old', 1, 1, 'typescript', 1, 1)",
        );
        db.run(
          "INSERT INTO files (path, content_hash, size, line_count, language, last_modified, indexed_at) VALUES ('src/b.ts', 'old', 1, 1, 'typescript', 1, 1)",
        );
        setMeta(db, "last_indexed_commit", base);

        await runCodemapIndex(db, { mode: "incremental", quiet: true });

        const aRow = db
          .query<{ path: string }>("SELECT path FROM files WHERE path = ?")
          .get("src/a.ts");
        expect(aRow).toBeFalsy();

        const bRow = db
          .query<{ content_hash: string }>(
            "SELECT content_hash FROM files WHERE path = ?",
          )
          .get("src/b.ts");
        expect(bRow?.content_hash).toBe(hashContent(bSource));
      } finally {
        closeDb(db);
      }
    });

    test("incremental re-index re-resolves type_heritage when the defining file changes", async () => {
      mkdirSync(join(projectRoot, "src"), { recursive: true });
      writeFileSync(
        join(projectRoot, "src/types.ts"),
        "export interface Base { x: string; }\nexport interface Child extends Base { y: string; }\n",
      );
      writeFileSync(join(projectRoot, "package.json"), "{}");
      const indexedAt = commitAll("add types");

      const db = openDb();
      try {
        await runCodemapIndex(db, { mode: "full", quiet: true });

        const beforeStale = db
          .query<{ resolution_kind: string; base_symbol_id: number | null }>(
            "SELECT resolution_kind, base_symbol_id FROM type_heritage WHERE child_name = 'Child'",
          )
          .get();
        expect(beforeStale?.resolution_kind).toBe("same-file");
        expect(beforeStale?.base_symbol_id).not.toBeNull();

        db.run(
          "UPDATE type_heritage SET base_symbol_id = NULL, base_file_path = NULL, resolution_kind = 'unresolved' WHERE child_name = 'Child'",
        );

        writeFileSync(
          join(projectRoot, "src/types.ts"),
          "export interface Base { x: string; z: boolean; }\nexport interface Child extends Base { y: string; }\n",
        );
        commitAll("extend base");

        setMeta(db, "last_indexed_commit", indexedAt);

        await runCodemapIndex(db, { mode: "incremental", quiet: true });

        const row = db
          .query<{
            base_symbol_id: number | null;
            resolution_kind: string;
            base_file_path: string | null;
          }>(
            "SELECT base_symbol_id, resolution_kind, base_file_path FROM type_heritage WHERE child_name = 'Child'",
          )
          .get();
        expect(row?.resolution_kind).toBe("same-file");
        expect(row?.base_file_path).toBe("src/types.ts");
        expect(row?.base_symbol_id).not.toBeNull();
      } finally {
        closeDb(db);
      }
    });

    test("incremental re-index re-resolves calls when the defining file changes", async () => {
      mkdirSync(join(projectRoot, "src"), { recursive: true });
      writeFileSync(
        join(projectRoot, "src/consumer.ts"),
        "function helper() { return 1; }\nexport function run() { helper(); }\n",
      );
      writeFileSync(join(projectRoot, "package.json"), "{}");
      const indexedAt = commitAll("add consumer");

      const db = openDb();
      try {
        await runCodemapIndex(db, { mode: "full", quiet: true });

        const beforeStale = db
          .query<{
            callee_symbol_id: number | null;
            callee_resolution_kind: string | null;
          }>(
            "SELECT callee_symbol_id, callee_resolution_kind FROM calls WHERE file_path = 'src/consumer.ts' AND callee_name = 'helper'",
          )
          .get();
        expect(beforeStale?.callee_resolution_kind).toBe("same-file");
        expect(beforeStale?.callee_symbol_id).not.toBeNull();

        db.run(
          "UPDATE calls SET callee_symbol_id = NULL, callee_resolution_kind = 'unresolved' WHERE file_path = 'src/consumer.ts' AND callee_name = 'helper'",
        );

        writeFileSync(
          join(projectRoot, "src/consumer.ts"),
          "function helper() { return 2; }\nexport function run() { helper(); }\n",
        );
        commitAll("change helper body");

        setMeta(db, "last_indexed_commit", indexedAt);

        await runCodemapIndex(db, { mode: "incremental", quiet: true });

        const row = db
          .query<{
            callee_symbol_id: number | null;
            callee_resolution_kind: string | null;
          }>(
            "SELECT callee_symbol_id, callee_resolution_kind FROM calls WHERE file_path = 'src/consumer.ts' AND callee_name = 'helper'",
          )
          .get();
        expect(row?.callee_resolution_kind).toBe("same-file");
        expect(row?.callee_symbol_id).not.toBeNull();
        expect(
          (
            db
              .query<{ n: number }>(
                "SELECT COUNT(*) AS n FROM unresolved_calls WHERE file_path = 'src/consumer.ts' AND callee_name = 'helper'",
              )
              .get() as { n: number }
          ).n,
        ).toBe(0);
      } finally {
        closeDb(db);
      }
    });

    test("files mode prints the requested performance breakdown", async () => {
      writeFileSync(join(projectRoot, "leaf.ts"), "export const leaf = 1;");
      const db = openCodemapDatabase(":memory:");
      const log = spyOn(console, "log").mockImplementation(() => {});
      try {
        const result = await runCodemapIndex(db, {
          mode: "files",
          files: ["leaf.ts"],
          performance: true,
        });

        expect(result.indexed).toBe(1);
        expect(log.mock.calls.flat().join("\n")).toMatch(
          /Performance breakdown \(ms\)[\s\S]*bindings:\s+\d+/,
        );
      } finally {
        log.mockRestore();
        db.close();
      }
    });

    test("a leaf type edit refreshes consumers through named and star re-exports", async () => {
      for (const [file, source] of Object.entries({
        "leaf.ts": "export interface T { old: string }",
        "types.ts": 'export type { T } from "./leaf";',
        "barrel.ts": 'export * from "./types";',
        "consumer.ts":
          'import type { T } from "./barrel"; export type Used = T;',
      })) {
        writeFileSync(join(projectRoot, file), source);
      }
      commitAll("index type re-export chain");
      const db = openCodemapDatabase(":memory:");
      const fresh = openCodemapDatabase(":memory:");
      try {
        await runCodemapIndex(db, { mode: "full", quiet: true });
        expect(
          db
            .query(
              "SELECT from_path, to_path, kind FROM dependencies WHERE from_path IN ('barrel.ts', 'types.ts') ORDER BY from_path",
            )
            .all(),
        ).toEqual([
          { from_path: "barrel.ts", to_path: "types.ts", kind: "static" },
          { from_path: "types.ts", to_path: "leaf.ts", kind: "static" },
        ]);
        const before = resolutionSnapshot(db);
        expect(before.bindings).toContainEqual(
          expect.objectContaining({
            file_path: "consumer.ts",
            name: "T",
            symbol_file: "leaf.ts",
            symbol_line: 1,
          }),
        );

        writeFileSync(
          join(projectRoot, "leaf.ts"),
          "\nexport interface T { current: number }",
        );
        commitAll("move and edit the leaf type");
        await runCodemapIndex(db, { mode: "incremental", quiet: true });
        await runCodemapIndex(fresh, { mode: "full", quiet: true });

        const after = resolutionSnapshot(db);
        expect(after.bindings).toContainEqual(
          expect.objectContaining({
            file_path: "consumer.ts",
            name: "T",
            symbol_file: "leaf.ts",
            symbol_line: 2,
          }),
        );
        expect(after).toEqual(resolutionSnapshot(fresh));
      } finally {
        fresh.close();
        db.close();
      }
    });

    test("reverse scope refresh updates cached importer hits and misses after retargeting", async () => {
      for (const [file, source] of Object.entries({
        "old.ts": "export const value = 1;",
        "new.ts": "export const value = 2;",
        "importer.ts":
          'import { value } from "./old"; export const used = value;',
      })) {
        writeFileSync(join(projectRoot, file), source);
      }

      const db = openCodemapDatabase(":memory:");
      const createScope = bindingsEngine.createBindingResolveScope;
      const snapshots: { old: string[]; next: string[] }[] = [];
      const createScopeSpy = spyOn(
        bindingsEngine,
        "createBindingResolveScope",
      ).mockImplementation((database) => {
        const scope = createScope(database);
        return {
          ...scope,
          expand(paths) {
            snapshots.push({
              old: scope.expand(["old.ts"]),
              next: scope.expand(["new.ts"]),
            });
            return scope.expand(paths);
          },
        };
      });

      try {
        await runCodemapIndex(db, { mode: "full", quiet: true });
        writeFileSync(
          join(projectRoot, "importer.ts"),
          'import { value } from "./new"; export const used = value;',
        );
        writeFileSync(join(projectRoot, "new.ts"), "export const value = 3;");
        await runCodemapIndex(db, {
          mode: "files",
          files: ["importer.ts", "new.ts"],
          quiet: true,
        });

        expect(snapshots).toEqual([
          { old: ["old.ts", "importer.ts"], next: ["new.ts"] },
          { old: ["old.ts"], next: ["new.ts", "importer.ts"] },
        ]);
        expect(resolutionSnapshot(db).bindings).toContainEqual(
          expect.objectContaining({
            file_path: "importer.ts",
            name: "value",
            symbol_file: "new.ts",
          }),
        );
      } finally {
        createScopeSpy.mockRestore();
        db.close();
      }
    });

    test.each(["minimal", "wide barrel"])(
      "%s resolutions match a fresh index after each update mode",
      async (fixture) => {
        if (fixture === "minimal") {
          for (const path of [
            "src",
            "package.json",
            "tsconfig.json",
            ".codemap/config.json",
          ]) {
            mkdirSync(join(projectRoot, ".codemap"), { recursive: true });
            cpSync(
              join(import.meta.dir, "../../fixtures/minimal", path),
              join(projectRoot, path),
              { recursive: true },
            );
          }
        }
        mkdirSync(join(projectRoot, "src"), { recursive: true });
        const leaf = "src/leaf.ts";
        const width = fixture === "wide barrel" ? 64 : 1;
        const stars = [];
        for (let i = 0; i < width; i++) {
          const path = `src/branch-${i}.ts`;
          writeFileSync(
            join(projectRoot, path),
            i === 0
              ? 'export { leaf as run } from "./leaf";'
              : `export function branch${i}() {}`,
          );
          stars.push(`export * from "./branch-${i}";`);
        }
        writeFileSync(join(projectRoot, "src/wide.ts"), stars.join("\n"));
        writeFileSync(
          join(projectRoot, "src/outer.ts"),
          'export * from "./wide";',
        );
        writeFileSync(
          join(projectRoot, "src/use-leaf.ts"),
          'import { run } from "./outer"; import * as api from "./outer"; run(); api.run();',
        );
        writeFileSync(
          join(projectRoot, leaf),
          "export function leaf() { return 1; }",
        );
        commitAll("initial fixture");
        if (fixture === "minimal") {
          initCodemap(
            resolveCodemapConfig(
              projectRoot,
              await loadUserConfig(projectRoot),
            ),
          );
        }
        // The minimal fixture adds its tsconfig after the git-suite setup.
        configureResolver(
          projectRoot,
          fixture === "minimal" ? join(projectRoot, "tsconfig.json") : null,
        );

        const db = openCodemapDatabase(":memory:");
        try {
          await runCodemapIndex(db, { mode: "full", quiet: true });
          for (const mode of ["incremental", "files", "deletion"] as const) {
            if (mode === "deletion") {
              git(["rm", leaf]);
            } else {
              const padding = mode === "incremental" ? "\n" : "\n\n";
              writeFileSync(
                join(projectRoot, leaf),
                `${padding}export function leaf() { return 2; }`,
              );
            }
            commitAll(mode);
            await runCodemapIndex(
              db,
              mode === "files"
                ? { mode, files: [leaf], quiet: true }
                : { mode: "incremental", quiet: true },
            );

            const full = openCodemapDatabase(":memory:");
            try {
              await runCodemapIndex(full, { mode: "full", quiet: true });
              const actual = resolutionSnapshot(db);
              const expected = resolutionSnapshot(full);
              expect(actual.bindings).toEqual(expected.bindings);
              expect(actual.calls).toEqual(expected.calls);
              expect(actual.reExports).toEqual(expected.reExports);
            } finally {
              full.close();
            }
          }
        } finally {
          db.close();
        }
      },
    );

    test("incremental deletion-only run clears deleted file and runs call resolve", async () => {
      mkdirSync(join(projectRoot, "src"), { recursive: true });
      writeFileSync(
        join(projectRoot, "src/util.ts"),
        "export function helper() { return 1; }\n",
      );
      writeFileSync(join(projectRoot, "package.json"), "{}");
      const indexedAt = commitAll("add util");

      const db = openDb();
      try {
        await runCodemapIndex(db, { mode: "full", quiet: true });
        expect(
          db
            .query<{ name: string }>(
              "SELECT name FROM symbols WHERE file_path = 'src/util.ts' AND name = 'helper'",
            )
            .get()?.name,
        ).toBe("helper");

        git(["rm", "src/util.ts"]);
        commitAll("delete util");

        setMeta(db, "last_indexed_commit", indexedAt);

        const result = await runCodemapIndex(db, {
          mode: "incremental",
          quiet: true,
        });
        expect(result.idle).toBe(true);
        expect(
          db
            .query<{ path: string }>("SELECT path FROM files WHERE path = ?")
            .get("src/util.ts"),
        ).toBeFalsy();
        expect(getMeta(db, "last_indexed_commit")).not.toBe(indexedAt);
      } finally {
        closeDb(db);
      }
    });
  });

  // #380: an index rebuild drops `file_churn` (derived) and recreates it empty.
  // Manual `codemap ingest-churn` / `codemap ingest-coverage` data has no source
  // to restore it from, so it must outlive dropAll() like query_baselines and
  // coverage already do. Non-git root = the reported no-Git-history scenario.
  describe("ingested user data survives rebuilds (#380)", () => {
    const rebuildTriggers = [
      {
        name: "same-version schemaNeedsRebuild + --files",
        arm: (db: CodemapDatabase) => db.run("DROP TABLE evented_calls"),
        options: { mode: "files" as const, files: ["b.ts"] },
      },
      {
        name: "SCHEMA_VERSION mismatch + --files",
        arm: (db: CodemapDatabase) => setMeta(db, "schema_version", "40"),
        options: { mode: "files" as const, files: ["b.ts"] },
      },
      {
        name: "--full",
        arm: () => {},
        options: { mode: "full" as const },
      },
    ];

    test.each(rebuildTriggers)(
      "keeps ingested churn and coverage through $name",
      async ({ arm, options }) => {
        const root = mkdtempSync(join(tmpdir(), "codemap-preserve-ingest-"));
        try {
          writeFileSync(join(root, "a.ts"), "export const a = 1;");
          writeFileSync(join(root, "b.ts"), "export const b = 1;");
          initCodemap(resolveCodemapConfig(root, {}));
          configureResolver(root, null);

          const db = openCodemapDatabase(":memory:");
          try {
            await runCodemapIndex(db, { mode: "full", quiet: true });

            writeFileSync(
              join(root, "churn.json"),
              JSON.stringify([
                {
                  file_path: "a.ts",
                  commit_count: 42,
                  weighted_commits: 40.5,
                  lines_added: 7,
                  lines_removed: 2,
                  last_commit_at: "2026-06-01T00:00:00Z",
                  churn_trend: "stable",
                  computed_at: "2026-06-10T00:00:00Z",
                },
              ]),
            );
            const ingest = ingestChurnFromJsonFile(db, {
              projectRoot: root,
              path: "churn.json",
              manual: true,
            });
            expect(ingest.ok).toBe(true);

            upsertCoverageRows({
              db,
              projectRoot: root,
              rows: [{ file_path: "a.ts", line: 1, hit_count: 1 }],
              format: "istanbul",
              sourcePath: join(root, "coverage-final.json"),
            });

            arm(db);
            await runCodemapIndex(db, { ...options, quiet: true });

            expect(
              db
                .query(
                  "SELECT commit_count, lines_added, source FROM file_churn WHERE file_path = 'a.ts'",
                )
                .get(),
            ).toEqual({ commit_count: 42, lines_added: 7, source: "manual" });
            expect(
              db
                .query<{ n: number }>(
                  "SELECT COUNT(*) AS n FROM file_churn WHERE file_path = 'a.ts'",
                )
                .get(),
            ).toEqual({ n: 1 });
            expect(
              db
                .query(
                  "SELECT name, coverage_pct FROM coverage WHERE file_path = 'a.ts'",
                )
                .all(),
            ).toEqual([{ name: "a", coverage_pct: 100 }]);
          } finally {
            closeDb(db);
          }
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      },
    );

    test("does not adopt config-derived churn after churn.file is removed", async () => {
      const root = mkdtempSync(join(tmpdir(), "codemap-no-adopt-config-"));
      try {
        writeFileSync(join(root, "a.ts"), "export const a = 1;");
        writeFileSync(join(root, "b.ts"), "export const b = 1;");
        writeFileSync(
          join(root, "churn.json"),
          JSON.stringify([
            {
              file_path: "a.ts",
              commit_count: 77,
              weighted_commits: 70,
              lines_added: 9,
              lines_removed: 1,
              last_commit_at: null,
              churn_trend: null,
              computed_at: "2026-06-10T00:00:00Z",
            },
          ]),
        );
        initCodemap(
          resolveCodemapConfig(root, { churn: { file: "churn.json" } }),
        );
        configureResolver(root, null);

        const db = openCodemapDatabase(":memory:");
        try {
          await runCodemapIndex(db, { mode: "full", quiet: true });
          expect(
            db
              .query(
                "SELECT commit_count FROM file_churn WHERE file_path = 'a.ts'",
              )
              .get(),
          ).toEqual({ commit_count: 77 });

          // Config key removed: the pass now has no derived source, but these
          // rows were never the user's — they must not become user data.
          initCodemap(resolveCodemapConfig(root, {}));
          db.run("DROP TABLE evented_calls");
          await runCodemapIndex(db, {
            mode: "files",
            files: ["b.ts"],
            quiet: true,
          });

          expect(db.query("SELECT 1 FROM file_churn_ingest").get()).toBeNull();
          expect(db.query("SELECT 1 FROM file_churn").get()).toBeNull();
        } finally {
          closeDb(db);
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    test("keeps manual churn for an untracked file through a git-repo rebuild", async () => {
      const root = mkdtempSync(join(tmpdir(), "codemap-git-untracked-"));
      projectRoot = root;
      try {
        git(["init", "-q", "-b", "main"]);
        git(["config", "user.email", "t@example.com"]);
        git(["config", "user.name", "T"]);
        git(["config", "commit.gpgsign", "false"]);
        writeFileSync(join(root, "a.ts"), "export const a = 1;");
        // Untracked: git can never derive a churn row for it.
        writeFileSync(join(root, "manual.ts"), "export const m = 1;");
        initCodemap(resolveCodemapConfig(root, {}));
        configureResolver(root, null);
        git(["add", "a.ts"]);
        git(["commit", "-m", "seed", "--no-gpg-sign"]);

        const db = openCodemapDatabase(":memory:");
        try {
          await runCodemapIndex(db, { mode: "full", quiet: true });
          writeFileSync(
            join(root, "churn.json"),
            JSON.stringify([
              {
                file_path: "manual.ts",
                commit_count: 42,
                weighted_commits: 40.5,
                lines_added: 7,
                lines_removed: 2,
                last_commit_at: null,
                churn_trend: null,
                computed_at: "2026-06-10T00:00:00Z",
              },
            ]),
          );
          expect(
            ingestChurnFromJsonFile(db, {
              projectRoot: root,
              path: "churn.json",
              manual: true,
            }).ok,
          ).toBe(true);
          expect(
            db
              .query(
                "SELECT commit_count, source FROM file_churn WHERE file_path = 'manual.ts'",
              )
              .get(),
          ).toEqual({ commit_count: 42, source: "manual" });

          // Same-version rebuild: adoption must use per-row provenance, not
          // the presence of a repository-level derived source.
          db.run("DROP TABLE evented_calls");
          await runCodemapIndex(db, {
            mode: "files",
            files: ["a.ts"],
            quiet: true,
          });

          expect(
            db
              .query(
                "SELECT commit_count, source FROM file_churn WHERE file_path = 'manual.ts'",
              )
              .get(),
          ).toEqual({ commit_count: 42, source: "manual" });
          expect(
            db
              .query("SELECT source FROM file_churn WHERE file_path = 'a.ts'")
              .get(),
          ).toEqual({ source: "git" });
          // Exact provenance: only the hand-ingested row was adopted.
          expect(
            db
              .query(
                "SELECT file_path FROM file_churn_ingest ORDER BY file_path",
              )
              .all(),
          ).toEqual([{ file_path: "manual.ts" }]);
        } finally {
          closeDb(db);
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    // #380: a legacy `file_churn` without per-row provenance may hold manually
    // ingested data, so a rebuild never classifies it. It proceeds only when the
    // derived refresh it runs produces a row for every path (not merely that Git
    // lists the path); otherwise it stops before `dropAll()` and drops nothing.
    const legacyRebuildTriggers = [
      {
        name: "same-version schemaNeedsRebuild",
        arm: (db: CodemapDatabase) => db.run("DROP TABLE evented_calls"),
        options: { mode: "files" as const, files: ["a.ts"] },
      },
      {
        name: "SCHEMA_VERSION mismatch",
        arm: (db: CodemapDatabase) => setMeta(db, "schema_version", "40"),
        options: { mode: "files" as const, files: ["a.ts"] },
      },
      {
        name: "--full",
        arm: () => {},
        options: { mode: "full" as const },
      },
    ];

    const insertLegacyChurn = (
      db: CodemapDatabase,
      path: string,
      count: number,
    ) =>
      db.run(
        "INSERT INTO file_churn (file_path, commit_count, weighted_commits, lines_added, lines_removed, last_commit_at, churn_trend, computed_at) VALUES (?, ?, ?, 1, 0, NULL, NULL, '2026-06-10T00:00:00Z')",
        [path, count, count],
      );

    test.each(legacyRebuildTriggers)(
      "stops a legacy upgrade whose churn rows Git cannot recompute ($name)",
      async ({ arm, options }) => {
        const root = mkdtempSync(join(tmpdir(), "codemap-legacy-git-stop-"));
        projectRoot = root;
        try {
          writeFileSync(join(root, "a.ts"), "export const a = 1;");
          writeFileSync(join(root, "manual.ts"), "export const m = 1;");
          initCodemap(resolveCodemapConfig(root, {}));
          configureResolver(root, null);
          git(["init", "-q", "-b", "main"]);
          git(["config", "user.email", "t@example.com"]);
          git(["config", "user.name", "T"]);
          git(["config", "commit.gpgsign", "false"]);
          git(["add", "a.ts"]);
          git(["commit", "-m", "seed", "--no-gpg-sign"]);

          const db = openCodemapDatabase(":memory:");
          try {
            await runCodemapIndex(db, { mode: "full", quiet: true });

            // Pre-#380 state: no provenance column, rows only in `file_churn`.
            // `manual.ts` is untracked, so Git can never recompute its row —
            // the issue's own repro, which must not be guessed at.
            db.run("DELETE FROM file_churn");
            db.run("ALTER TABLE file_churn DROP COLUMN source");
            insertLegacyChurn(db, "a.ts", 7);
            insertLegacyChurn(db, "manual.ts", 42);

            arm(db);
            const filesBefore = db
              .query<{ n: number }>("SELECT COUNT(*) AS n FROM files")
              .get();
            const refusal = await runCodemapIndex(db, {
              ...options,
              quiet: true,
            }).then(
              () => null,
              (error: unknown) => error,
            );
            expect(refusal).toBeInstanceOf(LegacyChurnRefusalError);
            expect((refusal as Error).message).toContain(
              "codemap --full --discard-legacy-churn",
            );

            // Stopped before `dropAll()`: files, meta and both legacy rows are
            // still there.
            expect(
              db.query<{ n: number }>("SELECT COUNT(*) AS n FROM files").get(),
            ).toEqual(filesBefore);
            expect(
              db
                .query(
                  "SELECT file_path, commit_count FROM file_churn ORDER BY file_path",
                )
                .all(),
            ).toEqual([
              { file_path: "a.ts", commit_count: 7 },
              { file_path: "manual.ts", commit_count: 42 },
            ]);
          } finally {
            closeDb(db);
          }
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      },
    );

    test("rebuilds when the derived refresh rewrites every legacy path", async () => {
      const root = mkdtempSync(join(tmpdir(), "codemap-legacy-git-ok-"));
      projectRoot = root;
      try {
        writeFileSync(join(root, "a.ts"), "export const a = 1;");
        writeFileSync(join(root, "b.ts"), "export const b = 1;");
        initCodemap(resolveCodemapConfig(root, {}));
        configureResolver(root, null);
        git(["init", "-q", "-b", "main"]);
        git(["config", "user.email", "t@example.com"]);
        git(["config", "user.name", "T"]);
        git(["config", "commit.gpgsign", "false"]);
        git(["add", "a.ts"]);
        git(["commit", "-m", "seed", "--no-gpg-sign"]);

        const db = openCodemapDatabase(":memory:");
        try {
          await runCodemapIndex(db, { mode: "full", quiet: true });
          db.run("DELETE FROM file_churn");
          db.run("ALTER TABLE file_churn DROP COLUMN source");
          insertLegacyChurn(db, "a.ts", 7);

          // No refusal and no adoption: Git recomputes the only row.
          await runCodemapIndex(db, { mode: "full", quiet: true });
          expect(
            db.query("SELECT commit_count, source FROM file_churn").all(),
          ).toEqual([{ commit_count: 1, source: "git" }]);
          expect(db.query("SELECT 1 FROM file_churn_ingest").get()).toBeNull();
        } finally {
          closeDb(db);
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    // #398 item 1: the legacy gate previews derived paths against the *current*
    // index snapshot, and the rebuild that follows can narrow it. A path the
    // preview counted but the re-indexed scope no longer lists gets no derived
    // row, so the legacy value must be promoted instead of dropped.
    test("keeps a legacy row the re-indexed include no longer covers", async () => {
      const root = mkdtempSync(join(tmpdir(), "codemap-legacy-include-"));
      projectRoot = root;
      try {
        writeFileSync(join(root, "a.ts"), "export const a = 1;");
        writeFileSync(join(root, "b.ts"), "export const b = 1;");
        initCodemap(resolveCodemapConfig(root, {}));
        configureResolver(root, null);
        git(["init", "-q", "-b", "main"]);
        git(["config", "user.email", "t@example.com"]);
        git(["config", "user.name", "T"]);
        git(["config", "commit.gpgsign", "false"]);
        git(["add", "a.ts", "b.ts"]);
        git(["commit", "-m", "seed", "--no-gpg-sign"]);

        const db = openCodemapDatabase(":memory:");
        try {
          await runCodemapIndex(db, { mode: "full", quiet: true });
          db.run("DELETE FROM file_churn");
          db.run("ALTER TABLE file_churn DROP COLUMN source");
          insertLegacyChurn(db, "a.ts", 7);
          insertLegacyChurn(db, "b.ts", 42);

          // The preview still sees both paths in the index snapshot, so the gate
          // lets the rebuild proceed; the narrowed include then excludes b.ts.
          initCodemap(resolveCodemapConfig(root, { include: ["a.ts"] }));
          await runCodemapIndex(db, { mode: "full", quiet: true });

          expect(
            db.query("SELECT path FROM files ORDER BY path").all(),
          ).toEqual([{ path: "a.ts" }]);
          // b.ts is out of scope: promoted to the preserved set (hidden from
          // file_churn until the path is indexed again), never dropped.
          expect(
            db
              .query(
                "SELECT file_path, commit_count FROM file_churn_ingest ORDER BY file_path",
              )
              .all(),
          ).toEqual([{ file_path: "b.ts", commit_count: 42 }]);
          expect(
            db.query("SELECT 1 FROM file_churn WHERE file_path = 'b.ts'").get(),
          ).toBeNull();
          expect(
            db
              .query(
                "SELECT commit_count, source FROM file_churn WHERE file_path = 'a.ts'",
              )
              .get(),
          ).toEqual({ commit_count: 1, source: "git" });

          // Widening the scope brings the preserved value back.
          initCodemap(resolveCodemapConfig(root, {}));
          await runCodemapIndex(db, { mode: "full", quiet: true });
          expect(
            db
              .query(
                "SELECT commit_count FROM file_churn_ingest WHERE file_path = 'b.ts'",
              )
              .get(),
          ).toEqual({ commit_count: 42 });
        } finally {
          closeDb(db);
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    test("--discard-legacy-churn proceeds and adopts nothing", async () => {
      const root = mkdtempSync(join(tmpdir(), "codemap-legacy-discard-"));
      projectRoot = root;
      try {
        writeFileSync(join(root, "a.ts"), "export const a = 1;");
        writeFileSync(join(root, "manual.ts"), "export const m = 1;");
        initCodemap(resolveCodemapConfig(root, {}));
        configureResolver(root, null);
        git(["init", "-q", "-b", "main"]);
        git(["config", "user.email", "t@example.com"]);
        git(["config", "user.name", "T"]);
        git(["config", "commit.gpgsign", "false"]);
        git(["add", "a.ts"]);
        git(["commit", "-m", "seed", "--no-gpg-sign"]);

        const db = openCodemapDatabase(":memory:");
        try {
          await runCodemapIndex(db, { mode: "full", quiet: true });
          db.run("DELETE FROM file_churn");
          db.run("ALTER TABLE file_churn DROP COLUMN source");
          insertLegacyChurn(db, "a.ts", 7);
          insertLegacyChurn(db, "manual.ts", 42);

          await runCodemapIndex(db, {
            mode: "full",
            quiet: true,
            discardLegacyChurn: true,
          });

          // The untracked row is gone (the user chose to drop it) and nothing
          // was promoted into the preserved set.
          expect(db.query("SELECT file_path FROM file_churn").all()).toEqual([
            { file_path: "a.ts" },
          ]);
          expect(db.query("SELECT 1 FROM file_churn_ingest").get()).toBeNull();
        } finally {
          closeDb(db);
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    /**
     * The state a rebuild killed after `dropAll()`/`createTables()` leaves: the
     * gate already staged the legacy rows, `dropAll()` keeps the staging table,
     * and `file_churn` is either empty and re-created with `source`
     * (`recreated`) or gone together with `meta` (`dropped`).
     */
    const interruptRebuild = (
      db: CodemapDatabase,
      shape: "recreated" | "dropped",
    ) => {
      db.run("DELETE FROM file_churn");
      db.run("ALTER TABLE file_churn DROP COLUMN source");
      insertLegacyChurn(db, "a.ts", 7);
      insertLegacyChurn(db, "manual.ts", 42);
      expect(
        adoptLegacyIngestedChurn(db, {
          derivedPaths: new Set(["a.ts", "manual.ts"]),
        }),
      ).toEqual({ ok: true });
      dropAll(db);
      if (shape === "recreated") createTables(db);
    };

    const interruptedRoot = async (
      prefix: string,
      shape: "recreated" | "dropped",
    ) => {
      const root = mkdtempSync(join(tmpdir(), prefix));
      projectRoot = root;
      writeFileSync(join(root, "a.ts"), "export const a = 1;");
      writeFileSync(join(root, "manual.ts"), "export const m = 1;");
      initCodemap(resolveCodemapConfig(root, {}));
      configureResolver(root, null);
      git(["init", "-q", "-b", "main"]);
      git(["config", "user.email", "t@example.com"]);
      git(["config", "user.name", "T"]);
      git(["config", "commit.gpgsign", "false"]);
      git(["add", "a.ts"]);
      git(["commit", "-m", "seed", "--no-gpg-sign"]);

      const db = openCodemapDatabase(":memory:");
      await runCodemapIndex(db, { mode: "full", quiet: true });
      interruptRebuild(db, shape);
      return { root, db };
    };

    test.each(["recreated", "dropped"] as const)(
      "--discard-legacy-churn clears staged churn an interrupted rebuild left (%s)",
      async (shape) => {
        const { root, db } = await interruptedRoot(
          "codemap-legacy-discard-staged-",
          shape,
        );
        try {
          await runCodemapIndex(db, {
            mode: "full",
            quiet: true,
            discardLegacyChurn: true,
          });

          // The rows the user discarded are gone, and the refresh cannot
          // promote them back: `manual.ts` is untracked, so Git wrote no row
          // for it and the staging table must not supply one.
          expect(db.query("SELECT file_path FROM file_churn").all()).toEqual([
            { file_path: "a.ts" },
          ]);
          expect(db.query("SELECT 1 FROM file_churn_ingest").get()).toBeNull();
          expect(
            db
              .query<{ n: number }>(
                "SELECT COUNT(*) AS n FROM file_churn_legacy",
              )
              .get(),
          ).toEqual({ n: 0 });
        } finally {
          closeDb(db);
          rmSync(root, { recursive: true, force: true });
        }
      },
    );

    test.each(["recreated", "dropped"] as const)(
      "a rebuild without the flag restores staged churn after an interrupted run (%s)",
      async (shape) => {
        const { root, db } = await interruptedRoot(
          "codemap-legacy-restore-staged-",
          shape,
        );
        try {
          await runCodemapIndex(db, { mode: "full", quiet: true });

          // Staging is the point: the row Git cannot rewrite survives as
          // preserved manual data, and the row it rewrote stays derived.
          expect(
            db
              .query(
                "SELECT file_path, commit_count, source FROM file_churn ORDER BY file_path",
              )
              .all(),
          ).toEqual([
            { file_path: "a.ts", commit_count: 1, source: "git" },
            { file_path: "manual.ts", commit_count: 42, source: "manual" },
          ]);
          expect(
            db
              .query(
                "SELECT file_path, commit_count FROM file_churn_ingest ORDER BY file_path",
              )
              .all(),
          ).toEqual([{ file_path: "manual.ts", commit_count: 42 }]);
        } finally {
          closeDb(db);
          rmSync(root, { recursive: true, force: true });
        }
      },
    );

    test("stops a legacy upgrade on a non-git root before a version-mismatch drop", async () => {
      const root = mkdtempSync(join(tmpdir(), "codemap-legacy-nogit-stop-"));
      try {
        writeFileSync(join(root, "a.ts"), "export const a = 1;");
        writeFileSync(join(root, "b.ts"), "export const b = 1;");
        initCodemap(resolveCodemapConfig(root, {}));
        configureResolver(root, null);

        const db = openCodemapDatabase(":memory:");
        try {
          await runCodemapIndex(db, { mode: "full", quiet: true });
          db.run("DELETE FROM file_churn");
          db.run("ALTER TABLE file_churn DROP COLUMN source");
          insertLegacyChurn(db, "a.ts", 42);

          // No Git, so no path can be proven recomputable: stop.
          setMeta(db, "schema_version", "40");
          await expect(
            runCodemapIndex(db, {
              mode: "files",
              files: ["b.ts"],
              quiet: true,
            }),
          ).rejects.toBeInstanceOf(LegacyChurnRefusalError);
          expect(
            db
              .query(
                "SELECT commit_count FROM file_churn WHERE file_path = 'a.ts'",
              )
              .get(),
          ).toEqual({ commit_count: 42 });
        } finally {
          closeDb(db);
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    test("--full rebuilds an earlier-v41 index that lost receiver_key", async () => {
      const root = mkdtempSync(join(tmpdir(), "codemap-legacy-evented-"));
      try {
        writeFileSync(join(root, "a.ts"), "export const a = 1;");
        writeFileSync(join(root, "b.ts"), "export const b = 1;");
        initCodemap(resolveCodemapConfig(root, {}));
        configureResolver(root, null);

        const db = openCodemapDatabase(":memory:");
        try {
          await runCodemapIndex(db, { mode: "full", quiet: true });
          // Earlier-v41 index: the EventEmitter dispatch substrate predates
          // `receiver_key`, and churn predates provenance. The schema check runs
          // against exactly this shape, before the rebuild that repairs it.
          db.run("ALTER TABLE file_churn DROP COLUMN source");
          insertLegacyChurn(db, "a.ts", 42);
          db.run("DROP INDEX idx_evented_calls_key");
          db.run("ALTER TABLE evented_calls DROP COLUMN receiver_key");

          // The legacy row has no provenance and there is no Git, so the user
          // opts out: the row goes and nothing is adopted.
          await runCodemapIndex(db, {
            mode: "full",
            quiet: true,
            discardLegacyChurn: true,
          });

          // Rebuilt, not aborted: the column is back and the index is whole.
          expect(
            db
              .query(
                "SELECT 1 FROM pragma_table_info('evented_calls') WHERE name = 'receiver_key'",
              )
              .get(),
          ).not.toBeNull();
          expect(
            db.query<{ n: number }>("SELECT COUNT(*) AS n FROM files").get(),
          ).toEqual({ n: 2 });
          expect(db.query("SELECT 1 FROM file_churn").get()).toBeNull();
          expect(db.query("SELECT 1 FROM file_churn_ingest").get()).toBeNull();
        } finally {
          closeDb(db);
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    test("stops a legacy upgrade before dropAll, then honors the opt-out", async () => {
      const root = mkdtempSync(join(tmpdir(), "codemap-legacy-refuse-"));
      try {
        writeFileSync(join(root, "a.ts"), "export const a = 1;");
        writeFileSync(join(root, "b.ts"), "export const b = 1;");
        // `churn.file` covers `b.ts` only, so the legacy `a.ts` row has nothing
        // to replace it: a configured file is not a blanket licence to drop.
        writeFileSync(
          join(root, "churn.json"),
          JSON.stringify([
            {
              file_path: "b.ts",
              commit_count: 77,
              weighted_commits: 70,
              lines_added: 9,
              lines_removed: 1,
              last_commit_at: null,
              churn_trend: null,
              computed_at: "2026-06-10T00:00:00Z",
            },
          ]),
        );
        initCodemap(resolveCodemapConfig(root, {}));
        configureResolver(root, null);

        const db = openCodemapDatabase(":memory:");
        try {
          await runCodemapIndex(db, { mode: "full", quiet: true });
          // Pre-#380 index whose rows predate provenance, in a checkout that is
          // not a Git work tree: the config refresh the rebuild would run writes
          // no row for `a.ts`, so the rebuild must stop.
          db.run("ALTER TABLE file_churn DROP COLUMN source");
          db.run(
            "INSERT INTO file_churn (file_path, commit_count, weighted_commits, lines_added, lines_removed, last_commit_at, churn_trend, computed_at) VALUES ('a.ts', 42, 40.5, 7, 2, NULL, NULL, '2026-06-10T00:00:00Z')",
          );
          initCodemap(
            resolveCodemapConfig(root, { churn: { file: "churn.json" } }),
          );

          const filesBefore = db
            .query<{ n: number }>("SELECT COUNT(*) AS n FROM files")
            .get();
          const refusal = await runCodemapIndex(db, {
            mode: "full",
            quiet: true,
          }).then(
            () => null,
            (error: unknown) => error,
          );
          expect(refusal).toBeInstanceOf(LegacyChurnRefusalError);
          const message = (refusal as Error).message;
          expect(message).toContain("produces no row");
          expect(message).toContain("codemap --full --discard-legacy-churn");
          expect(message).toContain("codemap ingest-churn <your file>");

          // Stopped before `dropAll()`: files, meta and the legacy rows are all
          // still there.
          expect(
            db.query<{ n: number }>("SELECT COUNT(*) AS n FROM files").get(),
          ).toEqual(filesBefore);
          expect(
            db
              .query(
                "SELECT commit_count FROM file_churn WHERE file_path = 'a.ts'",
              )
              .get(),
          ).toEqual({ commit_count: 42 });

          // The explicit opt-out drops what cannot be proven and rebuilds; the
          // configured churn.file then supplies the derived rows it covers.
          await runCodemapIndex(db, {
            mode: "full",
            quiet: true,
            discardLegacyChurn: true,
          });
          expect(
            db
              .query(
                "SELECT commit_count, source FROM file_churn WHERE file_path = 'b.ts'",
              )
              .get(),
          ).toEqual({ commit_count: 77, source: "config" });
          expect(
            db.query("SELECT 1 FROM file_churn WHERE file_path = 'a.ts'").get(),
          ).toBeNull();
          expect(
            db
              .query<{ n: number }>(
                "SELECT COUNT(*) AS n FROM file_churn_ingest",
              )
              .get(),
          ).toEqual({ n: 0 });
        } finally {
          closeDb(db);
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    test("--discard-legacy-churn reaches the --files route that upgrades to a rebuild", async () => {
      const root = mkdtempSync(join(tmpdir(), "codemap-legacy-files-"));
      try {
        writeFileSync(join(root, "a.ts"), "export const a = 1;");
        writeFileSync(join(root, "manual.ts"), "export const m = 1;");
        initCodemap(resolveCodemapConfig(root, {}));
        configureResolver(root, null);

        const db = openCodemapDatabase(":memory:");
        try {
          await runCodemapIndex(db, { mode: "full", quiet: true });
          db.run("ALTER TABLE file_churn DROP COLUMN source");
          insertLegacyChurn(db, "manual.ts", 42);

          // No Git and no churn.file: the `--files` route refuses by default.
          await expect(
            runCodemapIndex(db, {
              mode: "files",
              files: ["a.ts"],
              quiet: true,
            }),
          ).rejects.toBeInstanceOf(LegacyChurnRefusalError);

          // ...and the same route honors the opt-out instead of dead-ending.
          await runCodemapIndex(db, {
            mode: "files",
            files: ["a.ts"],
            quiet: true,
            discardLegacyChurn: true,
          });
          expect(db.query("SELECT 1 FROM file_churn").get()).toBeNull();
          expect(db.query("SELECT 1 FROM file_churn_ingest").get()).toBeNull();
        } finally {
          closeDb(db);
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    test("proceeds when a configured churn.file covers every legacy row", async () => {
      const root = mkdtempSync(join(tmpdir(), "codemap-legacy-config-ok-"));
      try {
        writeFileSync(join(root, "a.ts"), "export const a = 1;");
        writeFileSync(
          join(root, "churn.json"),
          JSON.stringify([
            {
              file_path: "a.ts",
              commit_count: 77,
              weighted_commits: 70,
              lines_added: 9,
              lines_removed: 1,
              last_commit_at: null,
              churn_trend: null,
              computed_at: "2026-06-10T00:00:00Z",
            },
          ]),
        );
        initCodemap(resolveCodemapConfig(root, {}));
        configureResolver(root, null);

        const db = openCodemapDatabase(":memory:");
        try {
          await runCodemapIndex(db, { mode: "full", quiet: true });
          db.run("ALTER TABLE file_churn DROP COLUMN source");
          insertLegacyChurn(db, "a.ts", 42);
          // Not a Git work tree at all — but the config refresh this rebuild
          // runs rewrites `a.ts`, so no legacy value is lost and no refusal is
          // needed.
          initCodemap(
            resolveCodemapConfig(root, { churn: { file: "churn.json" } }),
          );

          await runCodemapIndex(db, { mode: "full", quiet: true });
          expect(
            db
              .query(
                "SELECT commit_count, source FROM file_churn WHERE file_path = 'a.ts'",
              )
              .get(),
          ).toEqual({ commit_count: 77, source: "config" });
          expect(db.query("SELECT 1 FROM file_churn_ingest").get()).toBeNull();
        } finally {
          closeDb(db);
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    test("stops for a staged-but-uncommitted file whose legacy row nothing rewrites", async () => {
      const root = mkdtempSync(join(tmpdir(), "codemap-legacy-staged-"));
      projectRoot = root;
      try {
        writeFileSync(join(root, "a.ts"), "export const a = 1;");
        writeFileSync(join(root, "staged.ts"), "export const s = 1;");
        initCodemap(resolveCodemapConfig(root, {}));
        configureResolver(root, null);
        git(["init", "-q", "-b", "main"]);
        git(["config", "user.email", "t@example.com"]);
        git(["config", "user.name", "T"]);
        git(["config", "commit.gpgsign", "false"]);
        git(["add", "a.ts"]);
        git(["commit", "-m", "seed", "--no-gpg-sign"]);
        // Tracked by Git's index, but there is no commit `git log` could read.
        git(["add", "staged.ts"]);

        const db = openCodemapDatabase(":memory:");
        try {
          await runCodemapIndex(db, { mode: "full", quiet: true });
          db.run("ALTER TABLE file_churn DROP COLUMN source");
          insertLegacyChurn(db, "staged.ts", 42);

          await expect(
            runCodemapIndex(db, { mode: "full", quiet: true }),
          ).rejects.toBeInstanceOf(LegacyChurnRefusalError);
          // Nothing dropped: the legacy value is still the only copy.
          expect(
            db
              .query(
                "SELECT commit_count FROM file_churn WHERE file_path = 'staged.ts'",
              )
              .get(),
          ).toEqual({ commit_count: 42 });
        } finally {
          closeDb(db);
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    test("stops for a tracked file whose history predates churn.since", async () => {
      const root = mkdtempSync(join(tmpdir(), "codemap-legacy-since-"));
      projectRoot = root;
      try {
        writeFileSync(join(root, "a.ts"), "export const a = 1;");
        initCodemap(resolveCodemapConfig(root, {}));
        configureResolver(root, null);
        git(["init", "-q", "-b", "main"]);
        git(["config", "user.email", "t@example.com"]);
        git(["config", "user.name", "T"]);
        git(["config", "commit.gpgsign", "false"]);
        git(["add", "a.ts"]);
        git(["commit", "-m", "seed", "--no-gpg-sign"]);

        const db = openCodemapDatabase(":memory:");
        try {
          await runCodemapIndex(db, { mode: "full", quiet: true });
          db.run("DELETE FROM file_churn");
          db.run("ALTER TABLE file_churn DROP COLUMN source");
          insertLegacyChurn(db, "a.ts", 42);
          // `HEAD..HEAD` is empty: tracked, yet `git log` yields no row.
          initCodemap(resolveCodemapConfig(root, { churn: { since: "HEAD" } }));

          await expect(
            runCodemapIndex(db, { mode: "full", quiet: true }),
          ).rejects.toBeInstanceOf(LegacyChurnRefusalError);
          expect(
            db
              .query(
                "SELECT commit_count FROM file_churn WHERE file_path = 'a.ts'",
              )
              .get(),
          ).toEqual({ commit_count: 42 });
        } finally {
          closeDb(db);
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    test("a manual re-ingest for a momentarily unindexed path is preserved", async () => {
      const root = mkdtempSync(join(tmpdir(), "codemap-reingest-unindexed-"));
      try {
        writeFileSync(join(root, "a.ts"), "export const a = 1;");
        writeFileSync(join(root, "manual.ts"), "export const m = 1;");
        initCodemap(resolveCodemapConfig(root, {}));
        configureResolver(root, null);

        const db = openCodemapDatabase(":memory:");
        try {
          await runCodemapIndex(db, { mode: "full", quiet: true });

          // Narrowed include: manual.ts drops out of the index snapshot.
          initCodemap(resolveCodemapConfig(root, { include: ["a.ts"] }));
          await runCodemapIndex(db, { mode: "full", quiet: true });
          expect(
            db.query("SELECT path FROM files ORDER BY path").all(),
          ).toEqual([{ path: "a.ts" }]);

          writeFileSync(
            join(root, "churn.json"),
            JSON.stringify(
              // `a.ts` keeps the payload applicable (a payload matching
              // nothing is refused); `manual.ts` is the out-of-scope row.
              [
                ["a.ts", 5],
                ["manual.ts", 42],
              ].map(([file_path, commit_count]) => ({
                file_path,
                commit_count,
                weighted_commits: 40.5,
                lines_added: 7,
                lines_removed: 2,
                last_commit_at: null,
                churn_trend: null,
                computed_at: "2026-06-10T00:00:00Z",
              })),
            ),
          );
          const ingest = ingestChurnFromJsonFile(db, {
            projectRoot: root,
            path: "churn.json",
            manual: true,
          });
          expect(ingest.ok).toBe(true);
          if (!ingest.ok) return;
          expect(ingest.ingested).toBe(2);
          // Preserved, but not visible while the path is out of scope.
          expect(
            db
              .query("SELECT 1 FROM file_churn WHERE file_path = 'manual.ts'")
              .get(),
          ).toBeNull();

          // Widened include: the preserved row fills the gap again.
          initCodemap(resolveCodemapConfig(root, {}));
          await runCodemapIndex(db, { mode: "full", quiet: true });
          expect(
            db
              .query(
                "SELECT commit_count, source FROM file_churn WHERE file_path = 'manual.ts'",
              )
              .get(),
          ).toEqual({ commit_count: 42, source: "manual" });
        } finally {
          closeDb(db);
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    test("a --full include that matches nothing keeps file_churn_ingest intact", async () => {
      const root = mkdtempSync(join(tmpdir(), "codemap-thin-full-"));
      try {
        writeFileSync(join(root, "a.ts"), "export const a = 1;");
        initCodemap(resolveCodemapConfig(root, {}));
        configureResolver(root, null);

        const db = openCodemapDatabase(":memory:");
        try {
          await runCodemapIndex(db, { mode: "full", quiet: true });
          writeFileSync(
            join(root, "churn.json"),
            JSON.stringify([
              {
                file_path: "a.ts",
                commit_count: 42,
                weighted_commits: 40.5,
                lines_added: 7,
                lines_removed: 2,
                last_commit_at: null,
                churn_trend: null,
                computed_at: "2026-06-10T00:00:00Z",
              },
            ]),
          );
          expect(
            ingestChurnFromJsonFile(db, {
              projectRoot: root,
              path: "churn.json",
              manual: true,
            }).ok,
          ).toBe(true);

          // Include globs that match nothing: the pass indexes zero files.
          initCodemap(resolveCodemapConfig(root, { include: ["src/**/*.ts"] }));
          await runCodemapIndex(db, { mode: "full", quiet: true });
          expect(
            db.query<{ n: number }>("SELECT COUNT(*) AS n FROM files").get(),
          ).toEqual({ n: 0 });
          expect(
            db
              .query<{ n: number }>(
                "SELECT COUNT(*) AS n FROM file_churn_ingest",
              )
              .get(),
          ).toEqual({ n: 1 });

          // The thin pass only hid the row; it comes back with the file scope.
          initCodemap(resolveCodemapConfig(root, {}));
          await runCodemapIndex(db, { mode: "full", quiet: true });
          expect(
            db
              .query(
                "SELECT commit_count FROM file_churn WHERE file_path = 'a.ts'",
              )
              .get(),
          ).toEqual({ commit_count: 42 });
        } finally {
          closeDb(db);
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });
});

describe("index summary line (#296)", () => {
  const coverage = {
    resolved: 26,
    unresolved: 1,
    not_indexed: 0,
    unresolved_ratio: 0.037,
  };

  test("full runs report the file count, duration, size and coverage", () => {
    expect(
      formatIndexSummary({
        mode: "full",
        indexed: 50,
        totalFiles: 50,
        elapsedMs: 412.4,
        databaseBytes: 1_468_006,
        coverage,
      }),
    ).toBe(
      "Indexed 50 files in 412ms · 1.4 MB database · 96.3% of local imports resolved",
    );
  });

  test("incremental runs report indexed of total and removals", () => {
    expect(
      formatIndexSummary({
        mode: "incremental",
        indexed: 2,
        deleted: 1,
        totalFiles: 49,
        elapsedMs: 2_350,
        databaseBytes: 819_200,
        coverage: {
          ...coverage,
          resolved: 0,
          unresolved: 0,
          unresolved_ratio: 0,
        },
      }),
    ).toBe(
      "Indexed 2 of 49 files, removed 1 in 2.4s · 800 KB database · no local imports",
    );
  });

  test("formats bytes and durations", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(15 * 1024)).toBe("15 KB");
    expect(formatBytes(3 * 1024 ** 3)).toBe("3.0 GB");
    expect(formatDuration(999)).toBe("999ms");
    expect(formatDuration(61_000)).toBe("61.0s");
  });

  test("an index run ends with the summary; quiet runs omit it", async () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-summary-"));
    writeFileSync(join(root, "a.ts"), 'import { b } from "./b";\nb();\n');
    writeFileSync(join(root, "b.ts"), "export function b() {}\n");
    initCodemap(resolveCodemapConfig(root, {}));
    configureResolver(root, null);
    const db = openCodemapDatabase(":memory:");
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      await runCodemapIndex(db, { mode: "full" });
      const lines = log.mock.calls.map((call) => String(call[0] ?? ""));
      expect(lines.at(-1)).toMatch(
        /^ {2}Indexed 2 files in (\d+ms|\d+\.\ds) · \d+(\.\d)? KB database · 100\.0% of local imports resolved$/,
      );

      log.mockClear();
      await runCodemapIndex(db, { mode: "full", quiet: true });
      expect(log).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
