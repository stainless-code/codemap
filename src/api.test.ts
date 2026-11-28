import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createCodemap } from "./api";
import { createReindexOnChange, runWatchLoop } from "./application/watcher";
import type { WatchBackend } from "./application/watcher";
import { openCodemapDatabase } from "./sqlite-db";
import { fixtureGitEnv } from "./test-helpers/git-env";
import { installCodemapTestTeardown } from "./test-helpers/runtime-reset";

installCodemapTestTeardown();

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
