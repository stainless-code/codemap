import { describe, expect, spyOn, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createCodemap } from "./api";
import {
  ensureEphemeralIndex,
  isEphemeralOperationPending,
} from "./application/ephemeral";
import { queryRows } from "./application/index-engine";
import { readIndexFreshness } from "./application/index-freshness";
import { runCodemapIndexIfNeeded } from "./application/run-index";
import { bootstrapCodemap } from "./cli/bootstrap-codemap";
import {
  closeDb,
  closeEphemeralDatabase,
  EPHEMERAL_NO_AUTO_INDEX_MESSAGE,
  EPHEMERAL_NOT_BUILT_MESSAGE,
  isEphemeralIndexBuilt,
  openReadonlyDb,
  peekEphemeralDatabase,
} from "./db";
import type { CodemapDatabase } from "./db";
import { replaceGit } from "./test-helpers/git-shim";
import { installCodemapTestTeardown } from "./test-helpers/runtime-reset";
import { snapshotTree } from "./test-helpers/tree-snapshot";

installCodemapTestTeardown();

const REPO_ROOT = join(import.meta.dir, "..");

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

function git(root: string, ...args: string[]): string {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
  );
  const result = Bun.spawnSync(["git", ...args], { cwd: root, env });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
}

function commitAll(root: string, message: string): void {
  git(root, "add", "-A");
  git(
    root,
    "-c",
    "user.name=Ephemeral Test",
    "-c",
    "user.email=ephemeral@example.com",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-q",
    "-m",
    message,
  );
}

function gitFixture(): string {
  const root = fixtureCopy();
  git(root, "init", "-q");
  commitAll(root, "base");
  writeFileSync(
    join(root, "src/ephemeral-added.ts"),
    "export function ephemeralAdded() {\n  return 1;\n}\n",
    "utf-8",
  );
  commitAll(root, "head");
  return root;
}

describe("ephemeral index build state", () => {
  test("a CLI-style close discards the build marker, so the next run rebuilds", async () => {
    const root = fixtureCopy();
    try {
      await bootstrapCodemap({ root, configFile: undefined, ephemeral: true });
      expect(await ensureEphemeralIndex()).not.toBeNull();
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
      expect(await ensureEphemeralIndex()).toBeNull();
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
  test("index() and a query issued in the same tick serialize", async () => {
    const root = fixtureCopy();
    try {
      const cm = await createCodemap({ root, ephemeral: true });
      const sql = "SELECT COUNT(*) AS n FROM files";
      const indexing = cm.index({ mode: "full", quiet: true });
      const querying = cm.queryAsync(sql);
      expect(isEphemeralOperationPending()).toBe(true);

      const [indexed, queried] = await Promise.all([indexing, querying]);
      expect(indexed.indexed).toBeGreaterThan(0);
      expect(queried.rows).toEqual(queryRows(sql));
      expect((queried.rows[0] as { n: number }).n).toBeGreaterThan(0);
      expect(isEphemeralOperationPending()).toBe(false);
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

      const db = peekEphemeralDatabase();
      if (db === null) throw new Error("no in-memory handle");
      const target = "src/consumer.ts";
      writeFileSync(
        join(root, target),
        "export const rebuiltMarker = 1;\n",
        "utf-8",
      );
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
      expect(incremental.mode).toBe("full");
      expect(incremental.indexed).toBeGreaterThan(0);
      expect(isEphemeralIndexBuilt()).toBe(true);
      const { rows } = await first.queryAsync(
        "SELECT COUNT(*) AS n FROM symbols",
      );
      expect((rows[0] as { n: number }).n).toBeGreaterThan(0);
      expect(await ensureEphemeralIndex()).toBeNull();
      closeEphemeralDatabase();

      const second = await createCodemap({ root, ephemeral: true });
      const targeted = await second.index({
        mode: "files",
        files: ["src/consumer.ts"],
        quiet: true,
      });
      expect(targeted.mode).toBe("full");
      expect(targeted.indexed).toBeGreaterThan(1);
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
  test("query() names the missing build instead of an empty in-memory database", async () => {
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
      expect(() => cm.query("SELECT COUNT(*) AS n FROM symbols")).toThrow(
        EPHEMERAL_NOT_BUILT_MESSAGE,
      );

      await cm.queryAsync("SELECT COUNT(*) AS n FROM files");
      expect(() => cm.query("SELECT COUNT(*) AS n FROM symbols")).not.toThrow();

      cm.close();
      expect(() => cm.query("SELECT COUNT(*) AS n FROM symbols")).toThrow(
        EPHEMERAL_NOT_BUILT_MESSAGE,
      );
    } finally {
      closeEphemeralDatabase();
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  test("gate() builds the in-memory index on a fresh handle, like queryAsync", async () => {
    const root = fixtureCopy();
    try {
      const cm = await createCodemap({
        root,
        ephemeral: true,
        config: {
          gates: [
            {
              name: "any-file",
              level: "error",
              sql: "SELECT path FROM files",
            },
          ],
        },
      });
      expect(isEphemeralIndexBuilt()).toBe(false);
      const envelope = await cm.gate();
      expect(envelope.status).toBe("fail");
      expect(envelope.gates[0]?.count).toBeGreaterThan(0);
      expect(isEphemeralOperationPending()).toBe(false);
      expect(isEphemeralIndexBuilt()).toBe(true);
    } finally {
      closeEphemeralDatabase();
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  test("queryAsync checks the SQL before building the in-memory index", async () => {
    const root = fixtureCopy();
    try {
      const cm = await createCodemap({ root, ephemeral: true });
      expect(peekEphemeralDatabase()).toBeNull();
      await expect(cm.queryAsync("DROP TABLE symbols")).rejects.toThrow(
        "DROP is not allowed in queries",
      );
      expect(peekEphemeralDatabase()).toBeNull();
      await expect(cm.queryAsync("SELECT 1; SELECT 2")).rejects.toThrow(
        "Use `codemap query batch --stdin`",
      );
      expect(peekEphemeralDatabase()).toBeNull();
      expect(isEphemeralIndexBuilt()).toBe(false);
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
      expect(isEphemeralIndexBuilt()).toBe(false);
    } finally {
      closeEphemeralDatabase();
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);
});

describe("ephemeral mode guards", () => {
  test("a second ephemeral root is refused, naming the root that owns the process", async () => {
    const rootA = fixtureCopy();
    const rootB = fixtureCopy();
    try {
      await createCodemap({ root: rootA, ephemeral: true });
      const error = await createCodemap({
        root: rootB,
        ephemeral: true,
      }).catch((err: Error) => err);
      expect(String(error)).toContain("already in ephemeral mode for");
      expect(String(error)).toContain(rootA);
    } finally {
      closeEphemeralDatabase();
      rmSync(rootA, { recursive: true, force: true });
      rmSync(rootB, { recursive: true, force: true });
    }
  }, 120_000);

  test("a persistent runtime cannot switch to ephemeral mode", async () => {
    const root = fixtureCopy();
    try {
      await createCodemap({ root });
      await expect(createCodemap({ root, ephemeral: true })).rejects.toThrow(
        /cannot switch to ephemeral mode/,
      );
      await expect(
        bootstrapCodemap({ root, configFile: undefined, ephemeral: true }),
      ).rejects.toThrow(/cannot switch to ephemeral mode/);
    } finally {
      closeEphemeralDatabase();
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);
});

describe("ephemeral build races", () => {
  test("a query issued before index() still answers, in call order", async () => {
    const root = fixtureCopy();
    try {
      const cm = await createCodemap({ root, ephemeral: true });
      const sql = "SELECT COUNT(*) AS n FROM files";
      const querying = cm.queryAsync(sql);
      const indexing = cm.index({ mode: "full", quiet: true });
      const [queried, indexed] = await Promise.all([querying, indexing]);
      expect((queried.rows[0] as { n: number }).n).toBeGreaterThan(0);
      expect(indexed.indexed).toBeGreaterThan(0);
      expect(isEphemeralIndexBuilt()).toBe(true);
      expect(cm.query(sql)).toEqual(queryRows(sql));
    } finally {
      closeEphemeralDatabase();
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  test("close() queued behind index() lets the run finish, then discards the handle", async () => {
    const root = fixtureCopy();
    try {
      const cm = await createCodemap({ root, ephemeral: true });
      const indexing = cm.index({ mode: "full", quiet: true });
      cm.close();
      const indexed = await indexing;
      expect(indexed.indexed).toBeGreaterThan(0);
      expect(peekEphemeralDatabase()).toBeNull();
      expect(isEphemeralIndexBuilt()).toBe(false);
    } finally {
      closeEphemeralDatabase();
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  test("a batch of concurrent queries and runs all succeed over one build", async () => {
    const root = fixtureCopy();
    try {
      const cm = await createCodemap({ root, ephemeral: true });
      const sql = "SELECT COUNT(*) AS n FROM files";
      const [buildA, buildB, first, second, indexed, third] = await Promise.all(
        [
          ensureEphemeralIndex(),
          ensureEphemeralIndex(),
          cm.queryAsync(sql),
          cm.queryAsync(sql),
          cm.index({ mode: "full", quiet: true }),
          cm.queryAsync("SELECT COUNT(*) AS n FROM symbols"),
        ],
      );
      expect([buildA, buildB].filter((r) => r !== null)).toHaveLength(1);
      expect(indexed.indexed).toBeGreaterThan(0);
      const counts = [first, second, third].map(
        (result) => (result.rows[0] as { n: number }).n,
      );
      expect(counts[0]).toBeGreaterThan(0);
      expect(counts[0]).toBe(counts[1]);
      expect(counts[2]).toBeGreaterThan(0);
      expect(isEphemeralOperationPending()).toBe(false);
      expect(isEphemeralIndexBuilt()).toBe(true);
    } finally {
      closeEphemeralDatabase();
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  test("query() refuses while an index run is in flight, and works once it settles", async () => {
    const root = fixtureCopy();
    try {
      const cm = await createCodemap({ root, ephemeral: true });
      const sql = "SELECT COUNT(*) AS n FROM files";
      await cm.queryAsync(sql);
      const rebuild = cm.index({ mode: "full", quiet: true });
      expect(() => cm.query(sql)).toThrow(EPHEMERAL_NOT_BUILT_MESSAGE);
      await rebuild;
      expect(() => cm.query(sql)).not.toThrow();
      expect((cm.query(sql)[0] as { n: number }).n).toBeGreaterThan(0);
    } finally {
      closeEphemeralDatabase();
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  test("a same-root re-init builds the handle the next query reads", async () => {
    const root = fixtureCopy();
    try {
      const first = await createCodemap({ root, ephemeral: true });
      await first.queryAsync("SELECT COUNT(*) AS n FROM files");
      expect(isEphemeralIndexBuilt()).toBe(true);
      const second = await createCodemap({ root, ephemeral: true });
      expect(isEphemeralIndexBuilt()).toBe(false);
      const { rows } = await second.queryAsync(
        "SELECT COUNT(*) AS n FROM files",
      );
      expect((rows[0] as { n: number }).n).toBeGreaterThan(0);
      expect(isEphemeralIndexBuilt()).toBe(true);
    } finally {
      closeEphemeralDatabase();
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  test("a query right after index() waits for the rebuild instead of reading mid-run", async () => {
    const root = fixtureCopy();
    try {
      const cm = await createCodemap({ root, ephemeral: true });
      const sql = "SELECT COUNT(*) AS n FROM files";
      await cm.index({ mode: "full", quiet: true });
      const built = (await cm.queryAsync(sql)).rows;
      const rebuild = cm.index({ mode: "full", quiet: true });
      const during = cm.queryAsync(sql);
      const [rebuilt, duringRows] = await Promise.all([rebuild, during]);
      expect(rebuilt.indexed).toBeGreaterThan(0);
      expect(duringRows.rows).toEqual(built);
    } finally {
      closeEphemeralDatabase();
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  test("a same-root re-init waits for the queue, so a waiter keeps the handle it waited on", async () => {
    const root = fixtureCopy();
    try {
      const cm = await createCodemap({ root, ephemeral: true });
      const pending = cm.index({ mode: "full", quiet: true });
      const waiter = ensureEphemeralIndex();
      const reinit = createCodemap({ root, ephemeral: true });
      expect((await pending).indexed).toBeGreaterThan(0);
      expect(await waiter).toBeNull();
      await reinit;
      expect(isEphemeralIndexBuilt()).toBe(false);
      const { rows } = await cm.queryAsync("SELECT COUNT(*) AS n FROM files");
      expect((rows[0] as { n: number }).n).toBeGreaterThan(0);
    } finally {
      closeEphemeralDatabase();
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  test("a same-root re-init during a queryAsync build lands after the build", async () => {
    const root = fixtureCopy();
    try {
      const cm = await createCodemap({ root, ephemeral: true });
      let buildSettled = false;
      let reinitSawBuildSettled = false;
      const building = cm
        .queryAsync("SELECT COUNT(*) AS n FROM files")
        .finally(() => {
          buildSettled = true;
        });
      const reinit = createCodemap({ root, ephemeral: true }).then(() => {
        reinitSawBuildSettled = buildSettled;
      });
      const { rows } = await building;
      await reinit;
      expect(reinitSawBuildSettled).toBe(true);
      expect((rows[0] as { n: number }).n).toBeGreaterThan(0);
      expect(isEphemeralIndexBuilt()).toBe(false);
      const rebuilt = await cm.queryAsync("SELECT COUNT(*) AS n FROM files");
      expect(rebuilt.rows).toEqual(rows);
    } finally {
      closeEphemeralDatabase();
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);
});

describe("ephemeral base snapshots", () => {
  test("an introduced gate with --base is refused and writes no audit cache", async () => {
    const root = gitFixture();
    try {
      const cm = await createCodemap({
        root,
        ephemeral: true,
        config: {
          gates: [
            {
              name: "findings",
              level: "error",
              scope: "introduced",
              sql: "SELECT path FROM files",
            },
          ],
        },
      });
      await cm.queryAsync("SELECT COUNT(*) AS n FROM files");
      const before = snapshotTree(root);
      const refusal = await cm
        .gate({ base: "HEAD~1" })
        .catch((err: Error) => err);
      expect(String(refusal)).toMatch(
        /ephemeral mode can't evaluate base-scoped gates/,
      );
      expect(String(refusal)).toContain(join(root, ".codemap"));
      expect(snapshotTree(root)).toEqual(before);
      expect(existsSync(join(root, ".codemap", "audit-cache"))).toBe(false);
    } finally {
      closeEphemeralDatabase();
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  test("a changed gate with --base evaluates against the live index", async () => {
    const root = gitFixture();
    try {
      const cm = await createCodemap({
        root,
        ephemeral: true,
        config: {
          gates: [
            {
              name: "changed-files",
              level: "error",
              scope: "changed",
              sql: "SELECT path FROM files",
            },
          ],
        },
      });
      const envelope = await cm.gate({ base: "HEAD~1" });
      const rows = envelope.gates[0]?.rows as { path: string }[];
      expect(rows.map((row) => row.path)).toEqual(["src/ephemeral-added.ts"]);
      expect(existsSync(join(root, ".codemap", "audit-cache"))).toBe(false);
    } finally {
      closeEphemeralDatabase();
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  test.skipIf(process.platform === "win32")(
    "a new gate that can't be tried doesn't stop the counted ones",
    async () => {
      const root = gitFixture();
      const configFile = join(root, ".codemap/config.json");
      const gate = (name: string, scope: string) => ({
        name,
        scope,
        level: "error",
        sql: "SELECT path FROM files WHERE 0",
      });
      const counted = gate("counted", "all");
      writeFileSync(configFile, JSON.stringify({ gates: [counted] }));
      commitAll(root, "gate");
      const added = [gate("new", "introduced"), gate("touched", "changed")];
      writeFileSync(configFile, JSON.stringify({ gates: [counted, ...added] }));
      const restoreGit = replaceGit("*...HEAD*", "echo broken >&2; exit 1");
      try {
        const cm = await createCodemap({ root, ephemeral: true });
        expect(await cm.gate({ base: "HEAD" })).toMatchObject({
          status: "pass",
          gates: [{ name: "counted", count: 0 }],
          changes: {
            gates: [
              {
                name: "new",
                after_merge: {
                  error: expect.stringContaining("ephemeral mode"),
                },
              },
              {
                name: "touched",
                after_merge: { error: expect.stringContaining("broken") },
              },
            ],
          },
        });
      } finally {
        restoreGit();
        closeEphemeralDatabase();
        rmSync(root, { recursive: true, force: true });
      }
    },
    120_000,
  );

  test("an introduced gate refuses before building the in-memory index", async () => {
    const root = gitFixture();
    try {
      const cm = await createCodemap({
        root,
        ephemeral: true,
        config: {
          gates: [
            {
              name: "findings",
              level: "error",
              scope: "introduced",
              sql: "SELECT path FROM files",
            },
          ],
        },
      });
      expect(peekEphemeralDatabase()).toBeNull();
      const refusal = await cm
        .gate({ base: "HEAD~1" })
        .catch((err: Error) => err);
      expect(String(refusal)).toMatch(
        /ephemeral mode can't evaluate base-scoped gates/,
      );
      expect(peekEphemeralDatabase()).toBeNull();
      expect(isEphemeralIndexBuilt()).toBe(false);
    } finally {
      closeEphemeralDatabase();
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  test("a scoped gate with no base refuses before building the in-memory index", async () => {
    const root = gitFixture();
    try {
      for (const scope of ["introduced", "changed"] as const) {
        const cm = await createCodemap({
          root,
          ephemeral: true,
          config: {
            gates: [
              {
                name: "findings",
                level: "error",
                scope,
                sql: "SELECT path FROM files",
              },
            ],
          },
        });
        expect(peekEphemeralDatabase()).toBeNull();
        const refusal = await cm.gate().catch((err: Error) => err);
        expect(String(refusal)).toMatch(
          `Gate "findings" scope "${scope}" requires --base <ref>.`,
        );
        expect(peekEphemeralDatabase()).toBeNull();
        expect(isEphemeralIndexBuilt()).toBe(false);
      }
    } finally {
      closeEphemeralDatabase();
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);
});

describe("ephemeral read seams", () => {
  test("a read opened through the shared handle cannot write to it", async () => {
    const root = fixtureCopy();
    try {
      const cm = await createCodemap({ root, ephemeral: true });
      await cm.queryAsync("SELECT COUNT(*) AS n FROM files");
      const db = openReadonlyDb();
      try {
        expect(() => db.run("DROP TABLE symbols")).toThrow(/readonly/i);
        expect(() =>
          db.run("INSERT INTO meta (key, value) VALUES ('probe', '1')"),
        ).toThrow(/readonly/i);
        expect(db.query("SELECT COUNT(*) AS n FROM files").get()).toEqual(
          expect.objectContaining({ n: expect.any(Number) }),
        );
      } finally {
        closeDb(db, { readonly: true });
      }
      expect(
        await cm.index({ mode: "incremental", quiet: true }),
      ).toBeDefined();
      expect(countRows("SELECT COUNT(*) AS n FROM symbols")).toBeGreaterThan(0);
      expect(readIndexFreshness()).not.toBeNull();
      expect(countRows("SELECT COUNT(*) AS n FROM symbols")).toBeGreaterThan(0);
    } finally {
      closeEphemeralDatabase();
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);
});

describe("ephemeral index-not-needed seam", () => {
  test("runCodemapIndexIfNeeded refuses instead of indexing an in-memory handle", async () => {
    const root = fixtureCopy();
    try {
      const cm = await createCodemap({ root, ephemeral: true });
      await expect(
        runCodemapIndexIfNeeded(
          () => ({ mode: "full" }),
          () => "read",
        ),
      ).rejects.toThrow(EPHEMERAL_NOT_BUILT_MESSAGE);
      expect(isEphemeralIndexBuilt()).toBe(false);
      expect(peekEphemeralDatabase()).toBeNull();
      expect(cm.root).toBe(root);
      expect(cm.ephemeral).toBe(true);
      expect(cm.databasePath).toBe(":memory:");
    } finally {
      closeEphemeralDatabase();
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);
});

describe("ephemeral close", () => {
  test("closeAsync() reports the queued close, which lands after the run", async () => {
    const root = fixtureCopy();
    try {
      const cm = await createCodemap({ root, ephemeral: true });
      let runSettled = false;
      const indexing = cm.index({ mode: "full", quiet: true }).finally(() => {
        runSettled = true;
      });
      let closeSawRunSettled = false;
      const closing = cm.closeAsync().then(() => {
        closeSawRunSettled = runSettled;
      });
      expect((await indexing).indexed).toBeGreaterThan(0);
      await closing;
      expect(closeSawRunSettled).toBe(true);
      expect(peekEphemeralDatabase()).toBeNull();
    } finally {
      closeEphemeralDatabase();
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  test("a failing database close rejects closeAsync and never escapes close()", async () => {
    const root = fixtureCopy();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    const handles: CodemapDatabase[] = [];
    const spies: Array<{ mockRestore: () => void }> = [];
    const failNextClose = (): void => {
      const db = peekEphemeralDatabase();
      if (db === null) throw new Error("expected an in-memory handle");
      handles.push(db);
      spies.push(
        spyOn(db, "close").mockImplementation(() => {
          throw new Error("ephemeral close failed");
        }),
      );
    };
    try {
      const cm = await createCodemap({ root, ephemeral: true });
      await cm.queryAsync("SELECT COUNT(*) AS n FROM files");
      failNextClose();
      cm.close();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(unhandled).toEqual([]);
      expect(peekEphemeralDatabase()).toBeNull();
      await cm.queryAsync("SELECT COUNT(*) AS n FROM files");
      failNextClose();
      await expect(cm.closeAsync()).rejects.toThrow("ephemeral close failed");
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(unhandled).toEqual([]);
      expect(peekEphemeralDatabase()).toBeNull();
    } finally {
      for (const spy of spies) spy.mockRestore();
      for (const db of handles) db.close();
      process.off("unhandledRejection", onUnhandled);
      closeEphemeralDatabase();
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);
});
