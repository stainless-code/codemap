import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";
import { affectedTestsScope } from "./affected-tests-query";

installCodemapTestTeardown();

import { resolveCodemapConfig } from "../config";
import { closeDb, getMeta, openDb } from "../db";
import type { CodemapDatabase } from "../db";
import { configureResolver } from "../resolver";
import {
  getCodemapConfig,
  getDatabasePath,
  getProjectRoot,
  getTsconfigPath,
  initCodemap,
} from "../runtime";
import { executeAffectedTests } from "./affected-engine";
import * as churnIngest from "./churn-ingest";
import {
  META_COVERAGE_FILES,
  META_COVERAGE_STATE,
  readCoveredFiles,
  readIndexCoverage,
} from "./index-coverage";
import { readIndexFreshness } from "./index-freshness";
import type { IndexFreshness } from "./index-freshness";
import { acquireIndexLock, IndexLockHeldError } from "./index-lock";
import { readPreparedQuery } from "./query-freshness";
import * as queryPlanner from "./query-planner";
import { buildQueryPlan } from "./query-planner";
import { buildRecipeScope } from "./query-recipes";
import { runCodemapIndex, runScopedIndexFiles } from "./run-index";

const FIXTURE = join(import.meta.dir, "../../fixtures/minimal");
let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "codemap-scoped-index-"));
  cpSync(FIXTURE, root, {
    recursive: true,
    filter: (path) => !/[/\\]\.codemap[/\\](index\.db.*|.*\.lock)$/.test(path),
  });
  initCodemap(resolveCodemapConfig(root, undefined));
  configureResolver(getProjectRoot(), getTsconfigPath());
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function write(relPath: string, text: string): void {
  const path = join(root, relPath);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, "utf8");
}

function withDb<T>(fn: (db: CodemapDatabase) => T): T {
  const db = openDb();
  try {
    return fn(db);
  } finally {
    closeDb(db);
  }
}

async function fullIndexSync(): Promise<unknown> {
  const db = openDb();
  try {
    return await runCodemapIndex(db, { mode: "full", quiet: true });
  } finally {
    closeDb(db);
  }
}

/** Run the affected query through the prepared-query path, as the CLI does. */
async function affectedScoped(changed: string[]): Promise<unknown[]> {
  const scope = affectedTestsScope({
    max_depth: 50,
    changed_files: changed.join("\u001e"),
  });
  return readPreparedQuery(
    () => {
      const result = executeAffectedTests({ root, changedPaths: changed });
      if (!result.ok) throw new Error(result.error);
      return result.rows;
    },
    { scope },
  );
}

describe("scoped indexing — file-anchored recipes", () => {
  it("answers affected exactly like a full index on an unindexed repo", async () => {
    expect(existsSync(join(root, ".codemap", "index.db"))).toBe(false);
    const changed = ["src/lib/complexity-fixture.ts"];

    const scopedRows = await affectedScoped(changed);
    expect(existsSync(join(root, ".codemap", "index.db"))).toBe(true);
    expect(withDb((db) => readIndexCoverage(db)).coverage).toBe("partial");

    // The same fixture, now fully indexed: the answer must not change.
    await fullIndexSync();
    const full = executeAffectedTests({ root, changedPaths: changed });
    expect(full.ok).toBe(true);
    if (!full.ok) return;
    expect(scopedRows).toEqual(full.rows);
    expect(scopedRows.length).toBeGreaterThan(0);
  });

  it("follows barrel files to the test that imports through them", async () => {
    rmSync(join(root, "src"), { recursive: true, force: true });
    write("package.json", "{}\n");
    write(
      "src/lib/base.ts",
      'export function base(): string {\n  return "b";\n}\n',
    );
    write("src/lib/index.ts", 'export { base } from "./base";\n');
    write(
      "src/app/uses.ts",
      'import { base } from "../lib";\nexport const uses = base;\n',
    );
    write(
      "src/__tests__/uses.test.ts",
      'import { uses } from "../app/uses";\nexpect(uses).toBeDefined();\n',
    );
    const rows = (await affectedScoped(["src/lib/base.ts"])) as Array<{
      test_path: string;
      impact_depth: number;
    }>;
    expect(
      rows.map(({ test_path, impact_depth }) => ({ test_path, impact_depth })),
    ).toEqual([{ test_path: "src/__tests__/uses.test.ts", impact_depth: 3 }]);
  });

  it("records partial coverage with counts and the anchors it covered", async () => {
    const changed = ["src/lib/complexity-fixture.ts"];
    await affectedScoped(changed);

    const coverage = withDb((db) => readIndexCoverage(db));
    expect(coverage.coverage).toBe("partial");
    expect(coverage.anchors).toEqual(changed);
    expect(coverage.indexed_files).toBeGreaterThan(0);
    expect(coverage.include_set_files).toBeGreaterThan(coverage.indexed_files);
    const covered = withDb((db) => readCoveredFiles(db));
    expect(covered).toContain("src/lib/complexity-fixture.ts");
    expect(covered).toContain("src/__tests__/smoke.test.ts");
    expect(covered.length).toBe(coverage.indexed_files);

    const freshness = readIndexFreshness();
    expect(freshness?.coverage).toEqual(coverage);

    // A later full index clears the partial marker.
    await fullIndexSync();
    const full = withDb((db) => readIndexCoverage(db));
    expect(full.coverage).toBe("full");
    expect(full.indexed_files).toBe(full.include_set_files);
    withDb((db) => {
      expect(getMeta(db, META_COVERAGE_STATE)).toBe("full");
      expect(getMeta(db, META_COVERAGE_FILES)).toBeUndefined();
    });
  });

  it("rebuilds fully when a whole-repo recipe runs after a scoped run", async () => {
    await affectedScoped(["src/lib/complexity-fixture.ts"]);
    expect(withDb((db) => readIndexCoverage(db)).coverage).toBe("partial");

    const scope = buildRecipeScope("duplicates", undefined);
    expect(scope?.anchor).toBe("global");
    await readPreparedQuery(() => undefined, { scope });

    const coverage = withDb((db) => readIndexCoverage(db));
    expect(coverage.coverage).toBe("full");
    expect(coverage.indexed_files).toBe(coverage.include_set_files);
    withDb((db) => {
      expect(getMeta(db, "last_indexed_commit")).toBeDefined();
    });
  }, 120_000);

  it("refuses a whole-repo run on a partial index when auto-index is off", async () => {
    await affectedScoped(["src/lib/complexity-fixture.ts"]);
    const scope = buildRecipeScope("duplicates", undefined);
    await expect(
      readPreparedQuery(() => undefined, { scope, noAutoIndex: true }),
    ).rejects.toThrow(/partial/i);
  });

  it("still answers a scoped run on a partial index with auto-index off", async () => {
    const changed = ["src/lib/complexity-fixture.ts"];
    const first = await affectedScoped(changed);
    const freshnesses: (IndexFreshness | null)[] = [];
    const again = await readPreparedQuery(
      (freshness) => {
        freshnesses.push(freshness);
        const result = executeAffectedTests({ root, changedPaths: changed });
        if (!result.ok) throw new Error(result.error);
        return result.rows;
      },
      {
        scope: affectedTestsScope({
          max_depth: 50,
          changed_files: changed.join("\u001e"),
        }),
        noAutoIndex: true,
      },
    );
    expect(again).toEqual(first);
    // An allowed run on a partial index still reports what it covers.
    expect(freshnesses[0]?.coverage).toEqual(
      withDb((db) => readIndexCoverage(db)),
    );
    expect(freshnesses[0]?.coverage.coverage).toBe("partial");
  });
  it("reads a scoped result under the index lock and queue slot", async () => {
    const stateDir = getCodemapConfig().stateDir;
    let readRan = false;
    await readPreparedQuery(
      () => {
        // The ordinary path reads while holding the queue slot and the
        // cross-process lock; the scoped path must not release either first,
        // or a queued rebuild could interleave with this read.
        expect(() => acquireIndexLock(stateDir)).toThrow(IndexLockHeldError);
        readRan = true;
        return undefined;
      },
      {
        scope: affectedTestsScope({
          max_depth: 50,
          changed_files: "src/lib/complexity-fixture.ts",
        }),
      },
    );
    expect(readRan).toBe(true);
  });

  it("keeps full coverage and the commit stamp when a scoped run is promoted", async () => {
    await fullIndexSync();
    // A resolver input moves, so `runCodemapIndexBody` promotes the targeted
    // run to a full rebuild after this scoped caller asked for `mode: "files"`.
    write("package.json", '{"imports":{"#lib/*":"./src/lib/*"}}\n');
    const result = await runScopedIndexFiles({
      files: ["src/lib/complexity-fixture.ts"],
      anchors: ["src/lib/complexity-fixture.ts"],
      includeSetFiles: 47,
      quiet: true,
    });
    expect(result.mode).toBe("full");
    const coverage = withDb((db) => readIndexCoverage(db));
    expect(coverage.coverage).toBe("full");
    expect(coverage.indexed_files).toBe(coverage.include_set_files);
    expect(withDb((db) => getMeta(db, "last_indexed_commit"))).toBeDefined();
    expect(withDb((db) => getMeta(db, META_COVERAGE_FILES))).toBeUndefined();
  });

  it("labels a promoted scoped run `full`, matching the coverage it leaves", async () => {
    await affectedScoped(["src/lib/complexity-fixture.ts"]);
    expect(withDb((db) => readIndexCoverage(db)).coverage).toBe("partial");
    // Flipping the fts5 toggle promotes the targeted run to a full rebuild.
    initCodemap(resolveCodemapConfig(root, { fts5: true }));
    const freshnesses: (IndexFreshness | null)[] = [];
    await readPreparedQuery(
      (freshness) => {
        freshnesses.push(freshness);
        return undefined;
      },
      {
        scope: affectedTestsScope({
          max_depth: 50,
          changed_files: "src/lib/complexity-fixture.ts",
        }),
      },
    );
    expect(freshnesses[0]?.auto_indexed?.mode).toBe("full");
    expect(freshnesses[0]?.coverage.coverage).toBe("full");
    expect(freshnesses[0]?.auto_indexed?.files).toBe(
      freshnesses[0]?.coverage.indexed_files,
    );
  }, 120_000);

  it("reads the Git history once, in the run that completes the index", async () => {
    const churn = spyOn(churnIngest, "refreshFileChurn");
    try {
      await affectedScoped(["src/lib/complexity-fixture.ts"]);
      await affectedScoped(["src/api/client.ts"]);
      expect(churn).not.toHaveBeenCalled();
      // The fts5 toggle promotes a scoped run to a full rebuild.
      initCodemap(resolveCodemapConfig(root, { fts5: true }));
      await affectedScoped(["src/lib/complexity-fixture.ts"]);
      expect(withDb((db) => readIndexCoverage(db)).coverage).toBe("full");
      expect(churn).toHaveBeenCalledTimes(1);
    } finally {
      churn.mockRestore();
    }
  }, 120_000);

  it("reports the covered-set size, not the row count, for a partial index", async () => {
    await fullIndexSync();
    // The full index already holds every row; a scoped increment adds coverage
    // bookkeeping only, so the row count says nothing about what is covered.
    await runScopedIndexFiles({
      files: ["src/lib/complexity-fixture.ts"],
      anchors: ["src/lib/complexity-fixture.ts"],
      includeSetFiles: 47,
      quiet: true,
    });
    const coverage = withDb((db) => readIndexCoverage(db));
    const rows = withDb(
      (db) =>
        db.query<{ n: number }>("SELECT count(*) AS n FROM files").get()?.n ??
        0,
    );
    const covered = withDb((db) => readCoveredFiles(db));
    expect(coverage.coverage).toBe("partial");
    expect(coverage.indexed_files).toBe(covered.length);
    expect(coverage.indexed_files).toBeLessThan(rows);
  });

  it("plans a closure from the disk, never from a partial index", async () => {
    writeTwoChains();
    await affectedScoped([CHAIN_A]);
    const scope = affectedTestsScope({
      max_depth: 50,
      changed_files: CHAIN_B,
    });
    expect(scope).toBeDefined();
    if (scope === undefined) return;
    const plan = buildQueryPlan({
      anchor: scope.anchor,
      params: scope.params,
      sql: scope.sql,
      plan: scope.plan,
      root,
      databasePath: getDatabasePath(),
      autoIndex: false,
    });
    // The partial index covers chain A only; its `dependencies` rows cannot
    // describe chain B, so the plan must come from the on-disk walk.
    expect(plan.mode).toBe("scoped");
    expect(plan.files).toEqual(
      expect.arrayContaining([
        CHAIN_B,
        "src/app/other-uses.ts",
        "src/__tests__/other.test.ts",
      ]),
    );
  });

  it("plans the importers of an anchor deleted before the first index", async () => {
    writeTwoChains();
    rmSync(join(root, CHAIN_A));
    const scope = affectedTestsScope({
      max_depth: 50,
      changed_files: CHAIN_A,
    });
    expect(scope).toBeDefined();
    if (scope === undefined) return;
    const plan = buildQueryPlan({
      anchor: scope.anchor,
      params: scope.params,
      sql: scope.sql,
      plan: scope.plan,
      root,
      databasePath: getDatabasePath(),
    });
    expect(plan.mode).toBe("scoped");
    expect(plan.files).toEqual(
      expect.arrayContaining(["src/app/uses.ts", "src/__tests__/uses.test.ts"]),
    );
    // A gone anchor is a read path, not a file a scoped index can write.
    expect(plan.files).not.toContain(CHAIN_A);
  });

  it("scopes a deleted anchor's importers in and still answers", async () => {
    writeTwoChains();
    rmSync(join(root, CHAIN_A));
    const rows = (await affectedScoped([CHAIN_A])) as Array<{
      test_path: string;
      impact_depth: number;
    }>;
    expect(
      rows.map(({ test_path, impact_depth }) => ({ test_path, impact_depth })),
    ).toEqual([{ test_path: "src/__tests__/uses.test.ts", impact_depth: 2 }]);
    const covered = withDb((db) => readCoveredFiles(db));
    expect(covered).toEqual(
      expect.arrayContaining(["src/app/uses.ts", "src/__tests__/uses.test.ts"]),
    );
    expect(covered).not.toContain(CHAIN_A);
  });

  it("answers a second, different anchor from the same partial index", async () => {
    writeTwoChains();
    const first = await affectedScoped([CHAIN_A]);
    expect(first.length).toBeGreaterThan(0);
    // A second anchor, planned from the partial index that covers chain A.
    const second = await affectedScoped([CHAIN_B]);
    expect(second.length).toBeGreaterThan(0);
    expect(withDb((db) => readIndexCoverage(db)).coverage).toBe("partial");

    await fullIndexSync();
    for (const [changed, scopedRows] of [
      [CHAIN_A, first],
      [CHAIN_B, second],
    ] as const) {
      const full = executeAffectedTests({ root, changedPaths: [changed] });
      expect(full.ok).toBe(true);
      if (!full.ok) return;
      expect(scopedRows).toEqual(full.rows);
    }
  });

  it("refuses an anchor the partial index does not cover when auto-index is off", async () => {
    writeTwoChains();
    await affectedScoped([CHAIN_A]);
    const scope = affectedTestsScope({
      max_depth: 50,
      changed_files: CHAIN_B,
    });
    expect(scope).toBeDefined();
    const error: unknown = await readPreparedQuery(() => undefined, {
      scope,
      noAutoIndex: true,
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    const message = error instanceof Error ? error.message : "";
    expect(message).toMatch(/partial/i);
    expect(message).toContain(CHAIN_B);
    expect(message).toContain("codemap --full");
  });

  it("decides before planning: a full index pays for no plan", async () => {
    await fullIndexSync();
    // An added file leaves a full index behind the checkout, so a plan built
    // here would fall back to a whole-tree disk walk for its neighbours — work
    // the full-index path throws away. The walk lives inside the plan, so no
    // plan is the whole cost.
    write("src/lib/extra.ts", "export const extra = 1;\n");
    expect(withDb((db) => readIndexCoverage(db)).coverage).toBe("full");
    const planSpy = spyOn(queryPlanner, "buildQueryPlan");
    try {
      const rows = await affectedScoped(["src/lib/complexity-fixture.ts"]);
      expect(rows.length).toBeGreaterThan(0);
      expect(planSpy).not.toHaveBeenCalled();
    } finally {
      planSpy.mockRestore();
    }
    // The run kept the full index (an incremental refresh), not a scoped write.
    expect(withDb((db) => readIndexCoverage(db)).coverage).toBe("full");
  }, 120_000);

  const canMakeUnreadable =
    process.platform !== "win32" && process.getuid?.() !== 0;

  it.skipIf(!canMakeUnreadable)(
    "records only the files that have rows, so an unreadable file is not covered",
    async () => {
      write("src/lib/hidden.ts", "export const hidden = 1;\n");
      const hidden = join(root, "src/lib/hidden.ts");
      chmodSync(hidden, 0o000);
      try {
        await runScopedIndexFiles({
          files: ["src/lib/complexity-fixture.ts", "src/lib/hidden.ts"],
          anchors: ["src/lib/complexity-fixture.ts"],
          includeSetFiles: 48,
          quiet: true,
        });
        const covered = withDb((db) => readCoveredFiles(db));
        expect(covered).toContain("src/lib/complexity-fixture.ts");
        expect(covered).not.toContain("src/lib/hidden.ts");
      } finally {
        chmodSync(hidden, 0o644);
      }
      // No rows were written for it, so a run that needs it must refuse
      // rather than answer from a partial index.
      const ran = await readPreparedQuery(() => "ran", {
        scope: affectedTestsScope({
          max_depth: 50,
          changed_files: "src/lib/hidden.ts",
        }),
        noAutoIndex: true,
      }).catch((caught: unknown) => caught);
      expect(ran).toBeInstanceOf(Error);
      const message = ran instanceof Error ? ran.message : "";
      expect(message).toMatch(/partial/i);
      expect(message).toContain("src/lib/hidden.ts");
    },
  );

  it("holds the index lock until an async read resolves", async () => {
    const stateDir = getCodemapConfig().stateDir;
    let checked = false;
    const value = await readPreparedQuery(
      async () => {
        // A queued rebuild must not start while the read is still in flight.
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(() => acquireIndexLock(stateDir)).toThrow(IndexLockHeldError);
        checked = true;
        return "read";
      },
      {
        scope: affectedTestsScope({
          max_depth: 50,
          changed_files: "src/lib/complexity-fixture.ts",
        }),
      },
    );
    expect(value).toBe("read");
    expect(checked).toBe(true);
  });
});

const CHAIN_A = "src/lib/base.ts";
const CHAIN_B = "src/lib/other.ts";

/**
 * Two independent import chains, so a scoped run for one anchor covers nothing
 * the other needs — the cross-anchor case a partial index must never answer
 * from unrelated coverage.
 */
function writeTwoChains(): void {
  rmSync(join(root, "src"), { recursive: true, force: true });
  write("package.json", "{}\n");
  write(CHAIN_A, 'export function base(): string {\n  return "b";\n}\n');
  write(
    "src/app/uses.ts",
    'import { base } from "../lib/base";\nexport const uses = base;\n',
  );
  write(
    "src/__tests__/uses.test.ts",
    'import { uses } from "../app/uses";\nexpect(uses).toBeDefined();\n',
  );
  write(CHAIN_B, 'export function other(): string {\n  return "o";\n}\n');
  write(
    "src/app/other-uses.ts",
    'import { other } from "../lib/other";\nexport const otherUses = other;\n',
  );
  write(
    "src/__tests__/other.test.ts",
    'import { otherUses } from "../app/other-uses";\nexpect(otherUses).toBeDefined();\n',
  );
}
