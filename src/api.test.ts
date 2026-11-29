import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { createCodemap, runCodemapIndex } from "./api";
import {
  computeIndexFingerprint,
  readIndexFingerprint,
} from "./application/index-fingerprint";
import { readIndexFreshness } from "./application/index-freshness";
import { readPreparedQuery } from "./application/query-freshness";
import { getQueryRecipeSql } from "./application/query-recipes";
import { createReindexOnChange, runWatchLoop } from "./application/watcher";
import type { WatchBackend } from "./application/watcher";
import type { CodemapUserConfig } from "./config";
import { closeDb, openDb, upsertQueryBaseline } from "./db";
import { createModuleResolver } from "./resolver";
import { getCodemapConfig } from "./runtime";
import { openCodemapDatabase } from "./sqlite-db";
import { fixtureGitEnv } from "./test-helpers/git-env";
import { installCodemapTestTeardown } from "./test-helpers/runtime-reset";

installCodemapTestTeardown();

function fixtureGit(root: string, ...args: string[]): void {
  const result = spawnSync("git", args, {
    cwd: root,
    encoding: "utf8",
    env: fixtureGitEnv(),
  });
  expect(result.status, result.stderr).toBe(0);
}

function writeFixtureFiles(root: string, files: Record<string, string>): void {
  for (const [path, source] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), source);
  }
}

function commitFixture(root: string, ...files: string[]): void {
  fixtureGit(root, "add", ...files);
  fixtureGit(
    root,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "fixture",
  );
}

describe("createCodemap", () => {
  test("query runs against the index database", async () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-api-"));
    writeFileSync(join(root, "package.json"), "{}");
    const cm = await createCodemap({ root });
    const rows = cm.query("SELECT 1 as ok") as { ok: number }[];
    expect(rows[0]?.ok).toBe(1);
  });

  test("queryAsync builds and refreshes the index while query stays synchronous", async () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-api-auto-"));
    try {
      const file = join(root, "source.ts");
      writeFileSync(file, "export const First = 1;");
      const cm = await createCodemap({ root });
      expect(cm.query("SELECT 1 AS ok")).toEqual([{ ok: 1 }]);
      const sql = "SELECT name FROM symbols";
      expect(await cm.queryAsync(sql)).toMatchObject({
        rows: [{ name: "First" }],
        index_freshness: { auto_indexed: { mode: "full", files: 1 } },
      });
      writeFileSync(file, "export const Second = 2;");
      expect(cm.query(sql)).toEqual([{ name: "First" }]);
      expect(await cm.queryAsync(sql, { noAutoIndex: true })).toMatchObject({
        rows: [{ name: "First" }],
      });
      expect(await cm.queryAsync(sql)).toMatchObject({
        rows: [{ name: "Second" }],
        index_freshness: { auto_indexed: { mode: "incremental", files: 1 } },
      });
      expect((await cm.queryAsync(sql)).index_freshness).not.toHaveProperty(
        "auto_indexed",
      );
      expect(existsSync(cm.databasePath)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test.each(["full", "incremental"] as const)(
    "reads the %s automatic refresh before a queued full rebuild starts",
    async (mode) => {
      const root = mkdtempSync(join(tmpdir(), "codemap-api-queued-"));
      try {
        const file = join(root, "source.ts");
        writeFileSync(file, "export const First = 1;");
        const cm = await createCodemap({ root });
        if (mode === "incremental") {
          await cm.index({ mode: "full", quiet: true });
          writeFileSync(file, "export const Second = 2;");
        }
        const [query, rebuild] = await Promise.all([
          cm.queryAsync("SELECT count(*) AS n FROM symbols"),
          cm.index({ mode: "full", quiet: true }),
        ]);
        expect(rebuild.indexed).toBe(1);
        expect(query).toMatchObject({
          rows: [{ n: 1 }],
          index_freshness: { auto_indexed: { mode, files: 1 } },
        });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  test("keeps a queued explicit run's database handle open after an automatic refresh", async () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-api-handles-"));
    try {
      writeFileSync(join(root, "source.ts"), "export const First = 1;");
      const cm = await createCodemap({ root });
      await cm.index({ mode: "full", quiet: true });
      writeFileSync(join(root, "source.ts"), "export const Second = 2;");
      const db = openDb();
      try {
        const [query, explicit] = await Promise.all([
          cm.queryAsync("SELECT name FROM symbols"),
          runCodemapIndex(db, { mode: "incremental", quiet: true }),
        ]);
        expect(query.index_freshness?.auto_indexed?.mode).toBe("incremental");
        expect(explicit.idle).toBe(true);
        expect(db.query("SELECT name FROM symbols").all()).toEqual([
          { name: "Second" },
        ]);
      } finally {
        closeDb(db);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  const configChanges: {
    input: string;
    config: CodemapUserConfig;
    mode: "full" | "incremental";
    sql: string | undefined;
    edit?: { file: string; source: string };
  }[] = [
    {
      input: "include",
      config: { include: ["source.ts", "target.ts"] },
      mode: "full",
      sql: getQueryRecipeSql("files-largest"),
    },
    {
      input: "excludeDirNames",
      config: { excludeDirNames: ["nested"] },
      mode: "full",
      sql: getQueryRecipeSql("files-largest"),
    },
    {
      input: "tsconfigPath",
      config: { tsconfigPath: "aliases.json" },
      mode: "full",
      sql: "SELECT source, resolved_path FROM imports ORDER BY source",
    },
    {
      input: "tsconfig contents",
      config: { tsconfigPath: "aliases.json" },
      edit: { file: "aliases.json", source: "{}" },
      mode: "full",
      sql: "SELECT source, resolved_path FROM imports ORDER BY source",
    },
    {
      input: "fts5",
      config: { fts5: true },
      mode: "full",
      sql: "SELECT file_path FROM source_fts WHERE source_fts MATCH 'First'",
    },
    {
      input: "synthesis.heuristicCalls",
      config: { synthesis: { heuristicCalls: true } },
      mode: "full",
      sql: getQueryRecipeSql("call-resolution-stats"),
    },
    {
      input: "boundaries",
      config: {
        boundaries: [
          { name: "no-target", from_glob: "source.ts", to_glob: "target.ts" },
        ],
      },
      mode: "incremental",
      sql: getQueryRecipeSql("boundary-violations"),
    },
    {
      input: "churn.halfLifeDays",
      config: { churn: { halfLifeDays: 30 } },
      mode: "incremental",
      sql: "SELECT file_path, weighted_commits FROM file_churn ORDER BY file_path",
    },
    {
      input: "churn.since",
      config: { churn: { since: "HEAD" } },
      mode: "incremental",
      sql: "SELECT file_path, commit_count FROM file_churn ORDER BY file_path",
    },
    {
      input: "churn.file",
      config: { churn: { file: "churn.json" } },
      mode: "incremental",
      sql: "SELECT file_path, commit_count FROM file_churn ORDER BY file_path",
    },
    {
      input: "churn file contents",
      config: { churn: { file: "churn.json" } },
      edit: {
        file: "churn.json",
        source: '[{"file_path":"source.ts","commit_count":7}]',
      },
      mode: "incremental",
      sql: "SELECT file_path, commit_count FROM file_churn ORDER BY file_path",
    },
  ];

  test.each(configChanges)(
    "$input refreshes before querying",
    async (entry) => {
      const root = mkdtempSync(join(tmpdir(), "codemap-api-config-"));
      try {
        mkdirSync(join(root, "nested"));
        writeFileSync(
          join(root, "source.ts"),
          `
        import { target } from "./target";
        import { target as alias } from "@local/target";
        export const First = target + alias;
      `,
        );
        writeFileSync(join(root, "target.ts"), "export const target = 1;");
        writeFileSync(
          join(root, "nested", "other.ts"),
          "export const other = 2;",
        );
        writeFileSync(
          join(root, "churn.json"),
          '[{"file_path":"source.ts","commit_count":42}]',
        );
        writeFileSync(
          join(root, "aliases.json"),
          '{"compilerOptions":{"paths":{"@local/*":["./*"]}}}',
        );
        fixtureGit(root, "init", "-q");
        commitFixture(
          root,
          "source.ts",
          "target.ts",
          "nested/other.ts",
          "churn.json",
          "aliases.json",
        );
        const before = await createCodemap({
          root,
          config: entry.edit === undefined ? undefined : entry.config,
        });
        await before.index({ mode: "full", quiet: true });

        if (entry.edit !== undefined) {
          writeFileSync(join(root, entry.edit.file), entry.edit.source);
        }
        const cm =
          entry.edit === undefined
            ? await createCodemap({ root, config: entry.config })
            : before;
        if (entry.sql === undefined) throw new Error("Missing recipe SQL");
        const automatic = await cm.queryAsync(entry.sql);
        await cm.index({ mode: "full", quiet: true });
        const manual = cm.query(entry.sql);
        if (entry.input === "boundaries") {
          expect(manual).toMatchObject([{ rule_name: "no-target" }]);
        }
        if (entry.input === "include") {
          expect(manual).toHaveLength(2);
          writeFileSync(
            join(root, "nested", "other.ts"),
            "export const other = 3;",
          );
          expect((await cm.queryAsync(entry.sql)).rows).toEqual(manual);
        }
        expect(automatic.rows).toEqual(manual);
        expect(automatic.index_freshness?.auto_indexed?.mode).toBe(entry.mode);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  const resolverInputs: {
    input: string;
    files: Record<string, string>;
    change: Record<string, string>;
    source: string;
    stale: string;
    fresh: string;
  }[] = [
    {
      input: "an inherited tsconfig paths map",
      files: {
        "tsconfig.json": JSON.stringify({ extends: "./tsconfig.base.json" }),
        "tsconfig.base.json": JSON.stringify({
          compilerOptions: { paths: { "@local/*": ["./old/*"] } },
        }),
        "old/target.ts": "export const target = 'old';",
        "new/target.ts": "export const target = 'new';",
        "source.ts":
          "import { target } from '@local/target';\nexport const use = target;",
      },
      change: {
        "tsconfig.base.json": JSON.stringify({
          compilerOptions: { paths: { "@local/*": ["./new/*"] } },
        }),
      },
      source: "@local/target",
      stale: "old/target.ts",
      fresh: "new/target.ts",
    },
    {
      input: "a root package.json exports map",
      files: {
        "package.json": JSON.stringify({
          name: "resolver-fixture",
          exports: "./a.ts",
        }),
        "a.ts": "export const target = 'a';",
        "b.ts": "export const target = 'b';",
        "source.ts":
          "import { target } from 'resolver-fixture';\nexport const use = target;",
      },
      change: {
        "package.json": JSON.stringify({
          name: "resolver-fixture",
          exports: "./b.ts",
        }),
      },
      source: "resolver-fixture",
      stale: "a.ts",
      fresh: "b.ts",
    },
    {
      input: "a root package.json imports map",
      files: {
        "package.json": JSON.stringify({
          name: "resolver-fixture",
          imports: { "#target": "./a.ts" },
        }),
        "a.ts": "export const target = 'a';",
        "b.ts": "export const target = 'b';",
        "source.ts":
          "import { target } from '#target';\nexport const use = target;",
      },
      change: {
        "package.json": JSON.stringify({
          name: "resolver-fixture",
          imports: { "#target": "./b.ts" },
        }),
      },
      source: "#target",
      stale: "a.ts",
      fresh: "b.ts",
    },
  ];

  test.each(resolverInputs)(
    "refreshes imports when $input changes",
    async (entry) => {
      const root = mkdtempSync(join(tmpdir(), "codemap-api-resolver-"));
      try {
        writeFixtureFiles(root, entry.files);
        fixtureGit(root, "init", "-q");
        commitFixture(root, ".");
        const cm = await createCodemap({ root });
        await cm.index({ mode: "full", quiet: true });
        const sql = "SELECT source, resolved_path FROM imports ORDER BY source";
        expect(cm.query(sql)).toEqual([
          { source: entry.source, resolved_path: entry.stale },
        ]);

        writeFixtureFiles(root, entry.change);
        const automatic = await cm.queryAsync(sql);
        await cm.index({ mode: "full", quiet: true });
        const manual = cm.query(sql);
        expect(automatic.rows).toEqual([
          { source: entry.source, resolved_path: entry.fresh },
        ]);
        expect(automatic.rows).toEqual(manual);
        expect(automatic.index_freshness?.auto_indexed?.mode).toBe("full");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  test("resolves tsconfig aliases against the new paths after an automatic rebuild", async () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-api-resolver-"));
    try {
      writeFixtureFiles(root, {
        "tsconfig.json": JSON.stringify({
          compilerOptions: { paths: { "@local/*": ["./old/*"] } },
        }),
        "old/target.ts": "export const target = 'old';",
        "new/target.ts": "export const target = 'new';",
        "source.ts":
          "import { target } from '@local/target';\nexport const use = target;",
      });
      fixtureGit(root, "init", "-q");
      commitFixture(root, ".");
      const cm = await createCodemap({ root });
      await cm.index({ mode: "full", quiet: true });
      const sql = "SELECT source, resolved_path FROM imports ORDER BY source";
      expect(cm.query(sql)).toEqual([
        { source: "@local/target", resolved_path: "old/target.ts" },
      ]);

      writeFileSync(
        join(root, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: { paths: { "@local/*": ["./new/*"] } },
        }),
      );
      const automatic = await cm.queryAsync(sql);
      expect(automatic.rows).toEqual([
        { source: "@local/target", resolved_path: "new/target.ts" },
      ]);
      expect(automatic.index_freshness?.auto_indexed?.mode).toBe("full");
      // The fingerprint published by the rebuild must describe the new data.
      expect((await cm.queryAsync(sql)).index_freshness?.auto_indexed).toBe(
        undefined,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("refreshes imports when an extends base outside the project root changes", async () => {
    const parent = mkdtempSync(join(tmpdir(), "codemap-api-outside-"));
    const root = join(parent, "app");
    try {
      writeFixtureFiles(parent, {
        "base/tsconfig.base.json": JSON.stringify({
          compilerOptions: { paths: { "@local/*": ["../app/old/*"] } },
        }),
        "app/tsconfig.json": JSON.stringify({
          extends: "../base/tsconfig.base.json",
        }),
        "app/old/target.ts": "export const target = 'old';",
        "app/new/target.ts": "export const target = 'new';",
        "app/source.ts":
          "import { target } from '@local/target';\nexport const use = target;",
      });
      fixtureGit(root, "init", "-q");
      commitFixture(root, ".");
      const cm = await createCodemap({ root });
      await cm.index({ mode: "full", quiet: true });
      const sql = "SELECT source, resolved_path FROM imports ORDER BY source";
      expect(cm.query(sql)).toEqual([
        { source: "@local/target", resolved_path: "old/target.ts" },
      ]);

      // The resolver reads this file, so its paths map must be fingerprinted
      // even though it lives above the project root.
      writeFixtureFiles(parent, {
        "base/tsconfig.base.json": JSON.stringify({
          compilerOptions: { paths: { "@local/*": ["../app/new/*"] } },
        }),
      });
      const automatic = await cm.queryAsync(sql);
      expect(automatic.rows).toEqual([
        { source: "@local/target", resolved_path: "new/target.ts" },
      ]);
      expect(automatic.index_freshness?.auto_indexed?.mode).toBe("full");
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  test("refreshes imports when a parent package.json imports map changes", async () => {
    const parent = mkdtempSync(join(tmpdir(), "codemap-api-ancestor-"));
    const root = join(parent, "app");
    try {
      writeFixtureFiles(parent, {
        // The monorepo root owns the `#lib/*` map. The resolver reads it while
        // walking up from the importer, above the indexed root.
        "package.json": JSON.stringify({
          name: "monorepo",
          imports: { "#lib/*": "./app/old/*" },
        }),
        "app/src/a.ts":
          "import { target } from '#lib/target';\nexport const use = target;",
        "app/old/target.ts": "export const target = 'old';",
        "app/new/target.ts": "export const target = 'new';",
      });
      // Monorepo shape: the checkout root is above the indexed package, so the
      // ancestor manifest is neither in-root nor the `.git` stop itself.
      fixtureGit(parent, "init", "-q");
      commitFixture(root, ".");
      const cm = await createCodemap({ root });
      await cm.index({ mode: "full", quiet: true });
      const sql = "SELECT source, resolved_path FROM imports ORDER BY source";
      expect(cm.query(sql)).toEqual([
        { source: "#lib/target", resolved_path: "old/target.ts" },
      ]);

      writeFixtureFiles(parent, {
        "package.json": JSON.stringify({
          name: "monorepo",
          imports: { "#lib/*": "./app/new/*" },
        }),
      });
      const automatic = await cm.queryAsync(sql);
      expect(automatic.index_freshness?.auto_indexed?.mode).toBe("full");
      expect(automatic.rows).toEqual([
        { source: "#lib/target", resolved_path: "new/target.ts" },
      ]);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  test("refreshes imports when a directory import's main target changes", async () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-api-directory-import-"));
    try {
      writeFixtureFiles(root, {
        "src/a.ts":
          'import { target } from "../tools";\nexport const use = target;',
        // `include` keeps `tools/` out of the index, so no indexed file ever
        // changes: only `tools/package.json` `main` decides the target.
        "tools/package.json": JSON.stringify({
          name: "tools",
          main: "./a.ts",
        }),
        "tools/a.ts": "export const target = 'a';",
        "tools/b.ts": "export const target = 'b';",
      });
      fixtureGit(root, "init", "-q");
      commitFixture(root, ".");
      const cm = await createCodemap({
        root,
        config: { include: ["src/**/*.ts"] },
      });
      await cm.index({ mode: "full", quiet: true });
      const sql = "SELECT source, resolved_path FROM imports ORDER BY source";
      expect(cm.query(sql)).toEqual([
        { source: "../tools", resolved_path: "tools/a.ts" },
      ]);

      writeFixtureFiles(root, {
        "tools/package.json": JSON.stringify({
          name: "tools",
          main: "./b.ts",
        }),
      });
      const automatic = await cm.queryAsync(sql);
      expect(automatic.index_freshness?.auto_indexed?.mode).toBe("full");
      expect(automatic.rows).toEqual([
        { source: "../tools", resolved_path: "tools/b.ts" },
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("rebuilds conservatively when a shadowed ancestor manifest changes", async () => {
    const parent = mkdtempSync(join(tmpdir(), "codemap-api-shadowed-"));
    const root = join(parent, "app");
    try {
      writeFixtureFiles(parent, {
        "package.json": JSON.stringify({
          name: "monorepo",
          imports: { "#lib/*": "./app/old/*" },
        }),
        // Both targets exist, so the ancestor map would resolve if it applied.
        "app/old/target.ts": "export const target = 'old';",
        "app/new/target.ts": "export const target = 'new';",
        // `app/package.json` is the nearest scope of every indexed file and has
        // no `#lib/*` map, so the ancestor map above can never apply here.
        "app/package.json": JSON.stringify({ name: "app" }),
        "app/src/a.ts":
          "import { target } from '#lib/target';\nexport const use = target;",
      });
      fixtureGit(parent, "init", "-q");
      commitFixture(parent, ".");
      const cm = await createCodemap({ root });
      await cm.index({ mode: "full", quiet: true });
      const sql = "SELECT source, resolved_path FROM imports ORDER BY source";
      expect(cm.query(sql)).toEqual([
        { source: "#lib/target", resolved_path: null },
      ]);

      writeFixtureFiles(parent, {
        "package.json": JSON.stringify({
          name: "renamed",
          imports: { "#lib/*": "./app/new/*" },
        }),
      });
      const automatic = await cm.queryAsync(sql);
      // The superset rule hashes the shadowed map anyway: an unnecessary
      // rebuild is the accepted price of never certifying a stale index.
      expect(automatic.index_freshness?.auto_indexed?.mode).toBe("full");
      expect(automatic.rows).toEqual([
        { source: "#lib/target", resolved_path: null },
      ]);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  test("keeps a resolver-irrelevant package.json edit out of the rebuild path", async () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-api-metadata-"));
    try {
      writeFixtureFiles(root, {
        "package.json": JSON.stringify({
          name: "resolver-fixture",
          version: "1.0.0",
          imports: { "#target": "./a.ts" },
        }),
        "a.ts": "export const target = 'a';",
        "source.ts":
          "import { target } from '#target';\nexport const use = target;",
      });
      fixtureGit(root, "init", "-q");
      commitFixture(root, ".");
      const cm = await createCodemap({ root });
      await cm.index({ mode: "full", quiet: true });
      const sql = "SELECT source, resolved_path FROM imports ORDER BY source";
      expect(cm.query(sql)).toEqual([
        { source: "#target", resolved_path: "a.ts" },
      ]);

      writeFixtureFiles(root, {
        "package.json": JSON.stringify({
          name: "resolver-fixture",
          version: "2.0.0",
          scripts: { test: "bun test" },
          dependencies: { left: "1.0.0" },
          imports: { "#target": "./a.ts" },
        }),
      });
      const automatic = await cm.queryAsync(sql);
      expect(automatic.rows).toEqual([
        { source: "#target", resolved_path: "a.ts" },
      ]);
      // A version bump is not a resolver input: the edit is picked up as an
      // ordinary incremental refresh, never as a full rebuild of resolution.
      expect(automatic.index_freshness?.auto_indexed?.mode).toBe("incremental");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("rebuilds when a package.json appears after the index was built", async () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-api-manifest-"));
    try {
      writeFixtureFiles(root, {
        "package.json": JSON.stringify({
          name: "resolver-fixture",
          imports: { "#target": "./a.ts" },
        }),
        "a.ts": "export const target = 'a';",
        "source.ts":
          "import { target } from '#target';\nexport const use = target;",
      });
      fixtureGit(root, "init", "-q");
      commitFixture(root, ".");
      const cm = await createCodemap({ root });
      await cm.index({ mode: "full", quiet: true });

      writeFixtureFiles(root, {
        "packages/nested/package.json": JSON.stringify({
          name: "nested",
          imports: { "#inner": "./inner.ts" },
        }),
      });
      const automatic = await cm.queryAsync("SELECT 1");
      expect(automatic.index_freshness?.auto_indexed?.mode).toBe("full");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("rebuilds when a gitignored manifest the resolver reads changes", async () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-api-ignored-"));
    try {
      writeFixtureFiles(root, {
        ".gitignore": "package.json\n",
        "package.json": JSON.stringify({
          name: "resolver-fixture",
          imports: { "#target": "./a.ts" },
        }),
        "a.ts": "export const target = 'a';",
        "b.ts": "export const target = 'b';",
        "source.ts":
          "import { target } from '#target';\nexport const use = target;",
      });
      fixtureGit(root, "init", "-q");
      commitFixture(root, ".");
      const cm = await createCodemap({ root });
      await cm.index({ mode: "full", quiet: true });
      const sql = "SELECT source, resolved_path FROM imports ORDER BY source";
      expect(cm.query(sql)).toEqual([
        { source: "#target", resolved_path: "a.ts" },
      ]);

      // `.gitignore` keeps this manifest out of `git ls-files`, but the
      // resolver still reads it: skipping it persists stale resolutions.
      writeFixtureFiles(root, {
        "package.json": JSON.stringify({
          name: "resolver-fixture",
          imports: { "#target": "./b.ts" },
        }),
      });
      const automatic = await cm.queryAsync(sql);
      expect(automatic.index_freshness?.auto_indexed?.mode).toBe("full");
      expect(automatic.rows).toEqual([
        { source: "#target", resolved_path: "b.ts" },
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("rebuilds when a same-size manifest edit keeps its mtime", async () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-api-mtime-"));
    try {
      writeFixtureFiles(root, {
        "package.json": JSON.stringify({
          name: "resolver-fixture",
          imports: { "#target": "./a.ts" },
        }),
        "a.ts": "export const target = 'a';",
        "b.ts": "export const target = 'b';",
        "source.ts":
          "import { target } from '#target';\nexport const use = target;",
      });
      const manifest = join(root, "package.json");
      const fixed = new Date("2024-01-01T00:00:00.000Z");
      utimesSync(manifest, fixed, fixed);
      fixtureGit(root, "init", "-q");
      commitFixture(root, ".");
      const cm = await createCodemap({ root });
      await cm.index({ mode: "full", quiet: true });
      const sql = "SELECT source, resolved_path FROM imports ORDER BY source";
      expect(cm.query(sql)).toEqual([
        { source: "#target", resolved_path: "a.ts" },
      ]);

      const size = statSync(manifest).size;
      writeFixtureFiles(root, {
        "package.json": JSON.stringify({
          name: "resolver-fixture",
          imports: { "#target": "./b.ts" },
        }),
      });
      utimesSync(manifest, fixed, fixed);
      // `(mtime, size)` cannot tell these apart; the content can.
      expect(statSync(manifest).size).toBe(size);
      const automatic = await cm.queryAsync(sql);
      expect(automatic.index_freshness?.auto_indexed?.mode).toBe("full");
      expect(automatic.rows).toEqual([
        { source: "#target", resolved_path: "b.ts" },
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("rebuilds when an in-root manifest appears in a project without Git", async () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-api-nogit-manifest-"));
    try {
      writeFixtureFiles(root, {
        "a.ts": "export const target = 'a';",
        "packages/nested/source.ts": "export const nested = 'a';",
      });
      const cm = await createCodemap({
        root,
        config: { include: ["**/*.ts"] },
      });
      await cm.index({ mode: "full", quiet: true });

      // The new manifest can supply `imports` / `exports` to
      // `packages/nested/source.ts`, and `include` keeps it out of the indexed
      // set: only a fresh scan sees it, and there is no Git listing either.
      writeFixtureFiles(root, {
        "packages/nested/package.json": JSON.stringify({
          name: "nested",
          imports: { "#inner": "./inner.ts" },
        }),
      });
      const automatic = await cm.queryAsync("SELECT 1");
      expect(automatic.index_freshness?.auto_indexed?.mode).toBe("full");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("discovers an in-root manifest that include patterns do not select on the next query", async () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-api-include-"));
    try {
      writeFixtureFiles(root, {
        "package.json": JSON.stringify({ name: "resolver-fixture" }),
        "a.ts": "export const target = 'a';",
        "packages/nested/source.ts": "export const nested = 'a';",
      });
      fixtureGit(root, "init", "-q");
      commitFixture(root, ".");
      const cm = await createCodemap({
        root,
        config: { include: ["**/*.ts"] },
      });
      await cm.index({ mode: "full", quiet: true });

      // `include` does not select the manifest, so no indexed file changes: the
      // very next freshness check must still scan the manifest set afresh.
      writeFixtureFiles(root, {
        "packages/nested/package.json": JSON.stringify({
          name: "nested",
          imports: { "#inner": "./inner.ts" },
        }),
      });
      const automatic = await cm.queryAsync("SELECT 1");
      expect(automatic.index_freshness?.auto_indexed?.mode).toBe("full");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("re-syncs cached resolvers after another process rebuilt with new inputs", async () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-api-resync-"));
    try {
      writeFixtureFiles(root, {
        "tsconfig.json": JSON.stringify({
          compilerOptions: { paths: { "@local/*": ["./old/*"] } },
        }),
        "old/target.ts": "export const target = 'old';",
        "new/target.ts": "export const target = 'new';",
        "source.ts":
          "import { target } from '@local/target';\nexport const use = target;",
      });
      fixtureGit(root, "init", "-q");
      commitFixture(root, ".");
      const cm = await createCodemap({ root });
      await cm.index({ mode: "full", quiet: true });
      const sql = "SELECT source, resolved_path FROM imports ORDER BY source";
      expect(cm.query(sql)).toEqual([
        { source: "@local/target", resolved_path: "old/target.ts" },
      ]);

      // Another process owns its own resolver factories and rebuilds after the
      // config change; `cm` keeps the factories it built for the old paths.
      writeFixtureFiles(root, {
        "tsconfig.json": JSON.stringify({
          compilerOptions: { paths: { "@local/*": ["./new/*"] } },
        }),
      });
      const config = getCodemapConfig();
      const db = openDb();
      try {
        await runCodemapIndex(
          db,
          { mode: "full", quiet: true },
          {
            config,
            resolver: createModuleResolver(config.root, config.tsconfigPath),
          },
        );
      } finally {
        closeDb(db);
      }

      // `cm` only sees an edited source file, so its own fingerprint matches
      // and the refresh is incremental: its factories must still follow the
      // config another process already rebuilt with.
      writeFileSync(
        join(root, "source.ts"),
        "import { target } from '@local/target';\nexport const use = target + 1;",
      );
      const automatic = await cm.queryAsync(sql);
      expect(automatic.index_freshness?.auto_indexed?.mode).toBe("incremental");
      expect(automatic.rows).toEqual([
        { source: "@local/target", resolved_path: "new/target.ts" },
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("does not certify a resolver input that changed mid-run", async () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-api-midrun-"));
    try {
      writeFixtureFiles(root, {
        "tsconfig.json": JSON.stringify({
          compilerOptions: { paths: { "@local/*": ["./old/*"] } },
        }),
        "old/target.ts": "export const target = 'old';",
        "new/target.ts": "export const target = 'new';",
        "source.ts":
          "import { target } from '@local/target';\nexport const use = target;",
      });
      fixtureGit(root, "init", "-q");
      commitFixture(root, ".");
      const cm = await createCodemap({ root });
      await cm.index({ mode: "full", quiet: true });

      const config = getCodemapConfig();
      // The snapshot a rebuild with unchanged inputs should persist.
      const expected = computeIndexFingerprint(config, "").extraction;
      const workspace = createModuleResolver(config.root, config.tsconfigPath);
      let refreshes = 0;
      const resolver = {
        ...workspace,
        syncResolverInputs: (fingerprint: string) => {
          workspace.syncResolverInputs(fingerprint);
          refreshes++;
          // The config changes after the run took its snapshot, while the run
          // has not parsed anything yet: it must not certify that edit.
          writeFileSync(
            join(root, "tsconfig.json"),
            JSON.stringify({
              compilerOptions: { paths: { "@local/*": ["./new/*"] } },
            }),
          );
        },
      };
      const db = openDb();
      try {
        await runCodemapIndex(
          db,
          { mode: "full", quiet: true },
          { config, resolver },
        );
        expect(refreshes).toBe(1);
        expect(readIndexFingerprint(db)?.extraction).toBe(expected);
      } finally {
        closeDb(db);
      }

      const next = await cm.queryAsync("SELECT 1");
      expect(next.index_freshness?.auto_indexed?.mode).toBe("full");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("runs the prepared-query callback once when freshness changes mid-read", async () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-api-callback-"));
    try {
      const file = join(root, "source.ts");
      writeFileSync(file, "export const First = 1;");
      fixtureGit(root, "init", "-q");
      commitFixture(root, "source.ts");
      const cm = await createCodemap({ root });
      await cm.index({ mode: "full", quiet: true });
      // Stale before the read, so the refresh runs before the callback.
      writeFileSync(file, "export const Second = 2;");

      let callbacks = 0;
      let outputs = 0;
      let baselineWrites = 0;
      const log = console.log;
      console.log = () => {
        outputs++;
      };
      try {
        await readPreparedQuery((freshness) => {
          callbacks++;
          // Another freshness change inside the callback must not replay it.
          writeFileSync(file, "export const Third = 3;");
          console.log("query output");
          const db = openDb();
          try {
            upsertQueryBaseline(db, {
              name: "during-read",
              recipe_id: null,
              sql: "SELECT 1",
              rows_json: "[]",
              row_count: 0,
              git_ref: null,
              created_at: 1,
            });
            baselineWrites++;
          } finally {
            closeDb(db);
          }
          return freshness;
        });
      } finally {
        console.log = log;
      }

      expect(callbacks).toBe(1);
      expect(outputs).toBe(1);
      expect(baselineWrites).toBe(1);
      // The edit made inside the callback is real: the next read refreshes it.
      // This is the work a retry would have duplicated inside the callback.
      const next = await cm.queryAsync("SELECT 1");
      expect(next.index_freshness?.auto_indexed?.mode).toBe("incremental");
      const db = openDb();
      try {
        expect(
          db
            .query<{ n: number }>(
              "SELECT count(*) AS n FROM query_baselines WHERE name = 'during-read'",
            )
            .get(),
        ).toEqual({ n: 1 });
      } finally {
        closeDb(db);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("refreshes churn when HEAD advances after a working-tree refresh", async () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-api-churn-"));
    try {
      const file = join(root, "source.ts");
      const sql = "SELECT commit_count FROM file_churn";
      writeFileSync(file, "export const First = 1;");
      fixtureGit(root, "init", "-q");
      commitFixture(root, "source.ts");
      const cm = await createCodemap({ root });
      expect((await cm.queryAsync(sql)).rows).toEqual([{ commit_count: 1 }]);

      writeFileSync(file, "export const Second = 2;");
      expect(
        (await cm.queryAsync(sql)).index_freshness?.auto_indexed?.files,
      ).toBe(1);
      commitFixture(root, "source.ts");
      expect(
        readIndexFreshness({ include_disk_drift: true })?.disk_ahead_of_index,
      ).toBe(false);
      const result = await cm.queryAsync(sql);
      await cm.index({ mode: "full", quiet: true });
      expect(cm.query(sql)).toEqual([{ commit_count: 2 }]);
      expect(result).toMatchObject({
        rows: [{ commit_count: 2 }],
        index_freshness: {
          commit_drift: false,
          auto_indexed: { mode: "incremental", files: 0 },
        },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("queryAsync waits for another process holding the index lock", async () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-api-lock-"));
    const holder = Bun.spawn(
      [
        process.execPath,
        "-e",
        `import { acquireIndexLock } from "./src/application/index-lock";
         const release = acquireIndexLock(process.argv[1]);
         console.log("ready");
         await new Response(Bun.stdin.stream()).text();
         release();`,
        join(root, ".codemap"),
      ],
      { stdin: "pipe", stdout: "pipe", stderr: "inherit" },
    );
    try {
      const ready = holder.stdout.getReader();
      expect(new TextDecoder().decode((await ready.read()).value)).toBe(
        "ready\n",
      );
      ready.releaseLock();

      writeFileSync(join(root, "source.ts"), "export const First = 1;");
      const cm = await createCodemap({ root });
      const release = setTimeout(() => holder.stdin.end(), 200);
      try {
        expect((await cm.queryAsync("SELECT name FROM symbols")).rows).toEqual([
          { name: "First" },
        ]);
        expect(await holder.exited).toBe(0);
      } finally {
        clearTimeout(release);
      }
    } finally {
      holder.kill();
      await holder.exited;
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("queryAsync rebuilds when FTS5 changes without source edits", async () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-api-fts-"));
    try {
      writeFileSync(join(root, "source.ts"), "export const First = 1;");
      const sql =
        "SELECT file_path FROM source_fts WHERE source_fts MATCH 'First'";
      const cm = await createCodemap({ root, config: { fts5: false } });
      expect((await cm.queryAsync(sql)).rows).toEqual([]);

      const enabled = await createCodemap({ root, config: { fts5: true } });
      expect(await enabled.queryAsync(sql)).toMatchObject({
        rows: [{ file_path: "source.ts" }],
        index_freshness: { auto_indexed: { mode: "full", files: 1 } },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("rejects queries while watcher edits exceed the sync timeout", async () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-api-watch-"));
    try {
      const file = join(root, "source.ts");
      writeFileSync(file, "export const Old = 1;");
      const cm = await createCodemap({
        root,
        config: { watchSyncTimeoutMs: 25 },
      });
      const sql = "SELECT name FROM symbols";
      await cm.queryAsync(sql);

      let emit: Parameters<WatchBackend["start"]>[0]["onEvent"] | undefined;
      const unblock = Promise.withResolvers<void>();
      const reindex = createReindexOnChange({ quiet: true });
      const watcher = runWatchLoop({
        root,
        excludeDirNames: new Set(),
        onChange: async (paths) => {
          await unblock.promise;
          await reindex(paths);
        },
        debounceMs: 60_000,
        backend: {
          start({ onEvent }) {
            emit = onEvent;
          },
          stop: async () => {},
        },
      });
      try {
        writeFileSync(file, "export const New = 2;");
        emit?.("change", file);
        await expect(cm.queryAsync(sql)).rejects.toThrow(
          /25 ms.*Retry.*watcher/,
        );
        expect(await cm.queryAsync(sql, { noAutoIndex: true })).toMatchObject({
          rows: [{ name: "Old" }],
          index_freshness: { pending_sync: true },
        });
        unblock.resolve();
        expect(await cm.queryAsync(sql)).toMatchObject({
          rows: [{ name: "New" }],
          index_freshness: { pending_sync: false },
        });
      } finally {
        unblock.resolve();
        await watcher.stop();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("finds newly added files matched by a custom include outside Git", async () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-api-custom-"));
    try {
      const configFile = join(root, "config.json");
      writeFileSync(configFile, JSON.stringify({ include: ["**/*.custom"] }));
      writeFileSync(join(root, "a.custom"), "export const First = 1;");
      const cm = await createCodemap({ root, configFile });
      const sql = "SELECT path FROM files ORDER BY path";
      expect((await cm.queryAsync(sql)).rows).toEqual([{ path: "a.custom" }]);
      writeFileSync(join(root, "b.custom"), "export const Second = 2;");
      expect(await cm.queryAsync(sql)).toMatchObject({
        rows: [{ path: "a.custom" }, { path: "b.custom" }],
        index_freshness: { auto_indexed: { mode: "incremental", files: 1 } },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test.each([
    [
      "an older version",
      "UPDATE meta SET value = '40' WHERE key = 'schema_version'",
    ],
    ["a missing v41 column", "ALTER TABLE exports DROP COLUMN local_line"],
    [
      "imports.kind missing with token columns present",
      "ALTER TABLE imports DROP COLUMN kind",
    ],
  ])(
    "rebuilds a schema with %s even when sources have not changed",
    async (_label, damageSchema) => {
      const root = mkdtempSync(join(tmpdir(), "codemap-api-schema-"));
      try {
        writeFileSync(join(root, "source.ts"), "export const First = 1;");
        const cm = await createCodemap({ root });
        const sql = "SELECT name FROM symbols";
        await cm.queryAsync(sql);
        const db = openCodemapDatabase(cm.databasePath);
        try {
          db.run(damageSchema);
        } finally {
          db.close();
        }
        expect(
          await cm.queryAsync("SELECT local_line FROM exports"),
        ).toMatchObject({
          rows: [{ local_line: 1 }],
          index_freshness: { auto_indexed: { mode: "full", files: 1 } },
        });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  test("refreshes a file restored to HEAD after indexing its working-tree edit", async () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-api-git-"));
    const git = (...args: string[]) => {
      const result = spawnSync("git", args, {
        cwd: root,
        encoding: "utf8",
        env: fixtureGitEnv(),
      });
      expect(result.status, result.stderr).toBe(0);
    };
    try {
      const file = join(root, "source.ts");
      writeFileSync(file, "export const Committed = 1;");
      git("init", "-q");
      git("add", "source.ts");
      git(
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-qm",
        "source",
      );
      const cm = await createCodemap({ root });
      const sql = "SELECT name FROM symbols";
      await cm.queryAsync(sql);
      writeFileSync(file, "export const Working = 2;");
      expect(await cm.queryAsync(sql)).toMatchObject({
        rows: [{ name: "Working" }],
        index_freshness: { auto_indexed: { mode: "incremental", files: 1 } },
      });
      git("restore", "source.ts");
      expect(await cm.queryAsync(sql)).toMatchObject({
        rows: [{ name: "Committed" }],
        index_freshness: { auto_indexed: { mode: "incremental", files: 1 } },
      });

      const configured = await createCodemap({
        root,
        config: { churn: { halfLifeDays: 30 } },
      });
      expect(
        (
          await configured.queryAsync(
            "SELECT value FROM meta WHERE key = 'churn_config_fingerprint'",
          )
        ).rows,
      ).toEqual([{ value: "30|" }]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("reindexes a tracked file restored after its indexed deletion", async () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-api-git-"));
    const git = (...args: string[]) => {
      const result = spawnSync("git", args, {
        cwd: root,
        encoding: "utf8",
        env: fixtureGitEnv(),
      });
      expect(result.status, result.stderr).toBe(0);
    };
    try {
      const file = join(root, "source.ts");
      writeFileSync(file, "export const Committed = 1;");
      git("init", "-q");
      git("add", "source.ts");
      git(
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-qm",
        "source",
      );
      const cm = await createCodemap({ root });
      const sql = "SELECT name FROM symbols";
      await cm.queryAsync(sql);
      rmSync(file);
      expect(await cm.queryAsync(sql)).toMatchObject({
        rows: [],
        index_freshness: { auto_indexed: { mode: "incremental", files: 0 } },
      });
      git("restore", "source.ts");
      expect(await cm.queryAsync(sql)).toMatchObject({
        rows: [{ name: "Committed" }],
        index_freshness: { auto_indexed: { mode: "incremental", files: 1 } },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("throws when switching to a different root in the same process", async () => {
    const rootA = mkdtempSync(join(tmpdir(), "codemap-api-a-"));
    const rootB = mkdtempSync(join(tmpdir(), "codemap-api-b-"));
    writeFileSync(join(rootA, "package.json"), "{}");
    writeFileSync(join(rootB, "package.json"), "{}");
    await createCodemap({ root: rootA });
    await expect(createCodemap({ root: rootB })).rejects.toThrow(
      /cannot switch project root/,
    );
  });

  test("throws when config file is invalid at load", async () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-api-bad-"));
    const configPath = join(root, "bad.json");
    writeFileSync(configPath, JSON.stringify({ include: [1, 2] }));
    await expect(
      createCodemap({ root, configFile: configPath }),
    ).rejects.toThrow(/include/);
  });
});
