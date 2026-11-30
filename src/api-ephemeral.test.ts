import { describe, expect, test } from "bun:test";
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createCodemap } from "./api";
import { ensureEphemeralIndex } from "./application/ephemeral";
import { queryRows } from "./application/index-engine";
import { bootstrapCodemap } from "./cli/bootstrap-codemap";
import { closeEphemeralDatabase } from "./db";
import { installCodemapTestTeardown } from "./test-helpers/runtime-reset";

installCodemapTestTeardown();

const REPO_ROOT = join(import.meta.dir, "..");

/** Copy `fixtures/minimal` into a temp dir (no index db, no lock). */
function fixtureCopy(): string {
  const dir = mkdtempSync(
    join(realpathSync(tmpdir()), "codemap-api-ephemeral-"),
  );
  cpSync(join(REPO_ROOT, "fixtures/minimal"), dir, {
    recursive: true,
    filter: (path) => !/[/\\]\.codemap[/\\](index\.db.*|.*\.lock)$/.test(path),
  });
  return dir;
}

function countRows(sql: string): number {
  const rows = queryRows(sql) as { n: number }[];
  return rows[0]?.n ?? -1;
}

describe("ephemeral index build state", () => {
  test("a CLI-style close discards the build marker, so the next run rebuilds", async () => {
    const root = fixtureCopy();
    try {
      await bootstrapCodemap({ root, configFile: undefined, ephemeral: true });
      expect(await ensureEphemeralIndex()).not.toBeNull();
      // Exactly what the CLI does at end of run: discard the in-memory
      // database. The config object is unchanged, so the next build must not
      // trust a marker left over from the discarded handle.
      closeEphemeralDatabase();
      expect(await ensureEphemeralIndex()).not.toBeNull();
      expect(countRows("SELECT COUNT(*) AS n FROM files")).toBeGreaterThan(0);
    } finally {
      closeEphemeralDatabase();
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  test("Codemap#index() marks the in-memory index built, so the first query does not rebuild", async () => {
    const root = fixtureCopy();
    try {
      const cm = await createCodemap({ root, ephemeral: true });
      const indexed = await cm.index({ mode: "full", quiet: true });
      expect(indexed.indexed).toBeGreaterThan(0);
      // A second full index would return a fresh result; `null` means the
      // handle already holds the index `index()` built.
      expect(await ensureEphemeralIndex()).toBeNull();
      // Rows come from that index, not from a rebuild triggered by the query.
      writeFileSync(
        join(root, "src/after-index.ts"),
        "export const afterIndex = 1;\n",
        "utf-8",
      );
      const { rows } = await cm.queryAsync(
        "SELECT COUNT(*) AS n FROM symbols WHERE name = 'afterIndex'",
      );
      expect(rows).toEqual([{ n: 0 }]);
      expect(await ensureEphemeralIndex()).toBeNull();
    } finally {
      closeEphemeralDatabase();
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  test("concurrent first use builds the in-memory index once", async () => {
    const root = fixtureCopy();
    try {
      const cm = await createCodemap({ root, ephemeral: true });
      const sql = "SELECT COUNT(*) AS n FROM files";
      const [first, second] = await Promise.all([
        cm.queryAsync(sql),
        cm.queryAsync(sql),
      ]);
      expect(first.rows).toEqual(second.rows);
      expect((first.rows[0] as { n: number }).n).toBeGreaterThan(0);
      expect(await ensureEphemeralIndex()).toBeNull();

      // Exactly one build runs: the build result belongs to one caller only.
      cm.close();
      const builds = await Promise.all([
        ensureEphemeralIndex(),
        ensureEphemeralIndex(),
      ]);
      expect(builds.filter((result) => result !== null)).toHaveLength(1);
      expect(builds.filter((result) => result === null)).toHaveLength(1);
    } finally {
      closeEphemeralDatabase();
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  test("index_freshness describes the in-memory index", async () => {
    const root = fixtureCopy();
    try {
      const cm = await createCodemap({ root, ephemeral: true });
      const { rows, index_freshness } = await cm.queryAsync(
        "SELECT COUNT(*) AS n FROM files",
      );
      expect((rows[0] as { n: number }).n).toBeGreaterThan(0);
      expect(index_freshness).not.toBeNull();
      const meta = queryRows(
        "SELECT value FROM meta WHERE key = 'last_indexed_commit'",
      ) as { value: string }[];
      expect(meta).toHaveLength(1);
      expect(index_freshness?.last_indexed_commit).toBe(meta[0]?.value);
    } finally {
      closeEphemeralDatabase();
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  test("a later createCodemap() without ephemeral cannot leave ephemeral mode", async () => {
    const root = fixtureCopy();
    try {
      const cm = await createCodemap({ root, ephemeral: true });
      await cm.queryAsync("SELECT COUNT(*) AS n FROM files");
      await expect(createCodemap({ root })).rejects.toThrow(/ephemeral mode/);
      // The handle the caller still holds stays in memory.
      expect(cm.ephemeral).toBe(true);
      expect(cm.databasePath).toBe(":memory:");
      expect(countRows("SELECT COUNT(*) AS n FROM files")).toBeGreaterThan(0);
    } finally {
      closeEphemeralDatabase();
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  test("autoIndex: false in user config still builds the in-memory index", async () => {
    const root = fixtureCopy();
    try {
      const configPath = join(root, ".codemap/config.json");
      const existing = JSON.parse(readFileSync(configPath, "utf-8")) as Record<
        string,
        unknown
      >;
      writeFileSync(
        configPath,
        `${JSON.stringify({ ...existing, autoIndex: false }, null, 2)}\n`,
        "utf-8",
      );
      const cm = await createCodemap({ root, ephemeral: true });
      const { rows } = await cm.queryAsync("SELECT COUNT(*) AS n FROM files");
      expect((rows[0] as { n: number }).n).toBeGreaterThan(0);
    } finally {
      closeEphemeralDatabase();
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);
});
