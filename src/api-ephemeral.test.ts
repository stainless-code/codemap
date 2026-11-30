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
import {
  closeEphemeralDatabase,
  EPHEMERAL_NO_AUTO_INDEX_MESSAGE,
  EPHEMERAL_NOT_BUILT_MESSAGE,
  getEphemeralDatabase,
  getEphemeralIndexBuild,
  isEphemeralIndexBuilt,
} from "./db";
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

describe("ephemeral index serialization", () => {
  test("index() shares the in-flight first-use build instead of racing it", async () => {
    const root = fixtureCopy();
    try {
      const cm = await createCodemap({ root, ephemeral: true });
      const sql = "SELECT COUNT(*) AS n FROM files";
      // `index()` publishes its run before its first statement, so this is the
      // build every concurrent caller has to share.
      const indexing = cm.index({ mode: "full", quiet: true });
      const published = getEphemeralIndexBuild(getEphemeralDatabase());
      expect(published).not.toBeNull();
      // The first query lands while that build is in flight: it must join it
      // rather than start a second full index over the same handle.
      const querying = cm.queryAsync(sql);
      expect(getEphemeralIndexBuild(getEphemeralDatabase())).toBe(published);

      const [indexed, queried] = await Promise.all([indexing, querying]);
      expect(indexed.indexed).toBeGreaterThan(0);
      // The overlapping query answered from the finished index, not a
      // half-built one: its rows are the rows after the build settled.
      expect(queried.rows).toEqual(queryRows(sql));
      expect((queried.rows[0] as { n: number }).n).toBeGreaterThan(0);
      expect(getEphemeralIndexBuild(getEphemeralDatabase())).toBeNull();
      expect(isEphemeralIndexBuilt()).toBe(true);
    } finally {
      closeEphemeralDatabase();
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  test("a failed rebuild leaves the handle unbuilt, so the next query rebuilds", async () => {
    const root = fixtureCopy();
    try {
      const cm = await createCodemap({ root, ephemeral: true });
      await cm.index({ mode: "full", quiet: true });
      expect(isEphemeralIndexBuilt()).toBe(true);

      const db = getEphemeralDatabase();
      const target = "src/consumer.ts";
      writeFileSync(
        join(root, target),
        "export const rebuiltMarker = 1;\n",
        "utf-8",
      );
      // Fail the run after it has already mutated the handle: the stale rows
      // for `target` are deleted, then the replacement insert aborts.
      db.run(
        "CREATE TRIGGER fail_files_insert BEFORE INSERT ON files BEGIN SELECT RAISE(ABORT, 'injected rebuild failure'); END",
      );
      try {
        await expect(
          cm.index({ mode: "files", files: [target] }),
        ).rejects.toThrow(/injected rebuild failure/);
      } finally {
        db.run("DROP TRIGGER IF EXISTS fail_files_insert");
      }

      // A half-rewritten handle must never certify itself: the next read has to
      // rebuild instead of answering from the rows the failed run left behind.
      expect(isEphemeralIndexBuilt()).toBe(false);
      expect(await ensureEphemeralIndex()).not.toBeNull();
      const { rows } = await cm.queryAsync(
        "SELECT COUNT(*) AS n FROM symbols WHERE name = 'rebuiltMarker'",
      );
      expect(rows).toEqual([{ n: 1 }]);
    } finally {
      closeEphemeralDatabase();
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  test("incremental and files runs on a never-built handle build the whole index", async () => {
    const root = fixtureCopy();
    try {
      const first = await createCodemap({ root, ephemeral: true });
      const incremental = await first.index({
        mode: "incremental",
        quiet: true,
      });
      // There is nothing in memory to diff against, so the run is upgraded:
      // otherwise the handle would hold, and certify, a partial index.
      expect(incremental.mode).toBe("full");
      expect(incremental.indexed).toBeGreaterThan(0);
      expect(isEphemeralIndexBuilt()).toBe(true);
      const { rows } = await first.queryAsync(
        "SELECT COUNT(*) AS n FROM symbols",
      );
      expect((rows[0] as { n: number }).n).toBeGreaterThan(0);
      expect(await ensureEphemeralIndex()).toBeNull();
      closeEphemeralDatabase();

      // Same for a targeted run: `files` alone would be a partial index.
      const second = await createCodemap({ root, ephemeral: true });
      const targeted = await second.index({
        mode: "files",
        files: ["src/consumer.ts"],
        quiet: true,
      });
      expect(targeted.mode).toBe("full");
      expect(targeted.indexed).toBeGreaterThan(1);
      // The handle certifies that complete build, so the first query does not
      // rebuild it (and does not add a second build to the run).
      expect(isEphemeralIndexBuilt()).toBe(true);
      expect(await ensureEphemeralIndex()).toBeNull();
      const counts = await second.queryAsync("SELECT COUNT(*) AS n FROM files");
      expect((counts.rows[0] as { n: number }).n).toBeGreaterThan(1);
    } finally {
      closeEphemeralDatabase();
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);
});

describe("ephemeral reads without an index", () => {
  test("query(), gate and queryAsync name the missing build", async () => {
    const root = fixtureCopy();
    try {
      const cm = await createCodemap({
        root,
        ephemeral: true,
        config: {
          gates: [
            {
              name: "no-symbols",
              level: "error",
              sql: "SELECT COUNT(*) AS n FROM symbols",
            },
          ],
        },
      });
      // Never built: a synchronous read cannot wait for a build, and the raw
      // SQLite answer ("no such table: symbols") reads like a schema bug.
      expect(() => cm.query("SELECT COUNT(*) AS n FROM symbols")).toThrow(
        EPHEMERAL_NOT_BUILT_MESSAGE,
      );
      // The gate reads through the same seam and reports the same thing.
      await expect(cm.gate()).rejects.toThrow(EPHEMERAL_NOT_BUILT_MESSAGE);

      await cm.queryAsync("SELECT COUNT(*) AS n FROM files");
      expect(() => cm.query("SELECT COUNT(*) AS n FROM symbols")).not.toThrow();

      // close() discards the handle; the same read must say so again instead of
      // reporting a tableless database.
      cm.close();
      expect(() => cm.query("SELECT COUNT(*) AS n FROM symbols")).toThrow(
        EPHEMERAL_NOT_BUILT_MESSAGE,
      );
    } finally {
      closeEphemeralDatabase();
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  test("queryAsync refuses noAutoIndex, like --ephemeral --no-auto-index", async () => {
    const root = fixtureCopy();
    try {
      const cm = await createCodemap({ root, ephemeral: true });
      await expect(
        cm.queryAsync("SELECT 1", { noAutoIndex: true }),
      ).rejects.toThrow(EPHEMERAL_NO_AUTO_INDEX_MESSAGE);
      // Refused before paying for the index, not after.
      expect(isEphemeralIndexBuilt()).toBe(false);
    } finally {
      closeEphemeralDatabase();
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);
});
