import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createCodemap } from "./api";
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
