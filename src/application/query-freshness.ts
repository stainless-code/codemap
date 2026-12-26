import { existsSync } from "node:fs";

import {
  closeDb,
  OLD_INDEX_MESSAGE,
  openReadonlyDb,
  schemaNeedsRebuild,
} from "../db";
import type { CodemapDatabase } from "../db";
import { PackageLoadError } from "../lazy-packages";
import { getCodemapConfig, getDatabasePath } from "../runtime";
import { scannedGraph } from "./import-scan";
import type { IndexCoverage } from "./index-coverage";
import {
  readCoveredFiles,
  readIndexCoverage,
  scopedTo,
} from "./index-coverage";
import { runtimeIndexContext } from "./index-engine";
import {
  computeIndexFreshness,
  readCheapIndexFreshness,
} from "./index-freshness";
import type { IndexFreshness } from "./index-freshness";
import { uncoveredPlanRefusal, withCompleteIndex } from "./index-guard";
import { inspectIndex } from "./index-inspection";
import { buildQueryPlan } from "./query-planner";
import { runCodemapIndexIfNeeded } from "./run-index";
import {
  readsChurn,
  runScopedIndexQuery,
  scopeCanBePartial,
} from "./scoped-index";
import type { PreparedQueryScope } from "./scoped-index";
import {
  isBeforeFirstIndexRun,
  withinIndexWait,
  withOneIndexWait,
} from "./server-indexing";
import type { IndexWait } from "./server-indexing";
import type { IndexRefresh } from "./types";
import {
  catchUpWithDisk,
  drainWatchSync,
  getWatchBatchCount,
  getWatchSyncState,
  isIndexFreshForCall,
} from "./watcher";

export interface PreparedQueryOptions {
  noAutoIndex?: boolean | undefined;
  scope?: PreparedQueryScope | undefined;
  label?: string | undefined;
  readsChurn?: boolean | undefined;
}

function watcherHasWork(): boolean {
  const sync = getWatchSyncState();
  return sync.reindex_in_flight || sync.pending_paths > 0;
}

/**
 * Retries happen only before the callback: it may print rows or write a baseline.
 */
export function readPreparedQuery<T>(
  read: (freshness: IndexFreshness | null) => T | Promise<T>,
  options: boolean | PreparedQueryOptions = {},
): Promise<T> {
  return withinIndexWait((wait) =>
    refreshAndRead(
      (freshness) => {
        wait.startAnswer();
        return read(freshness);
      },
      typeof options === "boolean" ? { noAutoIndex: options } : options,
      wait,
    ),
  );
}

/** A lookup that reads `file_churn` has to say so with `needsChurn`. */
export async function readFreshLookup<T>(
  label: string,
  read: (freshness: IndexFreshness | null) => T | Promise<T>,
  scope?: PreparedQueryScope,
  needsChurn = false,
): Promise<T> {
  const { autoIndex, databasePath } = getCodemapConfig();
  if (databasePath === ":memory:") return read(null);
  return withOneIndexWait(async () => {
    if (!needsChurn && isIndexFreshForCall()) {
      const watched = await readWatchedIndex(label, () => read(null));
      if (watched !== undefined) return watched.answer;
    }
    if (autoIndex) {
      return readPreparedQuery(read, { label, scope, readsChurn: needsChurn });
    }
    return withCompleteIndex(label, async () =>
      read(await readCheckedFreshness(needsChurn)),
    );
  });
}

async function readWatchedIndex<T>(
  label: string,
  read: () => T | Promise<T>,
): Promise<{ answer: T } | undefined> {
  const answer = async () => ({
    answer: await withCompleteIndex(label, read),
  });
  const batches = getWatchBatchCount();
  const [isCurrent, early] = await Promise.allSettled([
    isWatchedIndexCurrent(),
    watcherHasWork() ? undefined : answer(),
  ]);
  if (isCurrent.status === "rejected") throw isCurrent.reason;
  if (!isCurrent.value) return undefined;
  if (batches !== getWatchBatchCount()) return answer();
  if (early.status === "rejected") throw early.reason;
  return early.value ?? answer();
}

export function isWatchedIndexCurrent(): Promise<boolean> {
  return withinIndexWait(async () => {
    if (!isBeforeFirstIndexRun() && !(await catchUpWithDisk())) return false;
    await settleWatcher();
    return isIndexFreshForCall();
  });
}

async function readCheckedFreshness(
  needsChurn: boolean,
): Promise<IndexFreshness> {
  const db = openReadonlyDb();
  try {
    return await checkIndexFreshness(db, "answers", needsChurn);
  } finally {
    closeDb(db, { readonly: true });
  }
}

export async function checkIndexFreshness(
  db: CodemapDatabase,
  results: string,
  needsChurn = true,
): Promise<IndexFreshness> {
  const { mode } = await inspectIndex(db, runtimeIndexContext(), needsChurn);
  const wouldRefresh = mode !== undefined;
  const cheap = computeIndexFreshness(db);
  if (!wouldRefresh && !cheap.pending_sync) {
    return { ...cheap, warning: null };
  }
  if (cheap.warning !== null) return cheap;
  const withDisk = computeIndexFreshness(db, { include_disk_drift: true });
  if (withDisk.warning !== null) return withDisk;
  return {
    ...cheap,
    warning: `Index is stale; run \`codemap\` to refresh it before trusting ${results}.`,
  };
}

async function settleWatcher(
  deadline = performance.now() + getCodemapConfig().watchSyncTimeoutMs,
): Promise<void> {
  if (!watcherHasWork()) return;
  if (!(await drainWatchSync(deadline - performance.now()))) {
    throw new Error(
      `Timed out waiting for index sync after ${getCodemapConfig().watchSyncTimeoutMs} ms. Retry after the watcher finishes.`,
    );
  }
}

async function refreshAndRead<T>(
  read: (freshness: IndexFreshness | null) => T | Promise<T>,
  opts: PreparedQueryOptions,
  wait: IndexWait,
): Promise<T> {
  const config = getCodemapConfig();
  if (config.databasePath === ":memory:") return await read(null);
  if (opts.noAutoIndex === true || !config.autoIndex) {
    const allowPartial = planIsCovered(
      opts.scope,
      opts.noAutoIndex === true ? "flag" : "config",
    );
    return await withCompleteIndex<T>(
      opts.label ?? "This query",
      () => {
        assertSchemaIsCurrent(config.databasePath);
        return read(readCheapIndexFreshness());
      },
      { allowPartial, allowUpgrade: false },
    );
  }

  if (opts.scope !== undefined && !watcherHasWork()) {
    const scoped = await runScopedIndexQuery(
      opts.scope,
      (run) => {
        const freshness = readCheapIndexFreshness();
        if (freshness === null) return read(null);
        return read({
          ...freshness,
          auto_indexed: {
            mode: run.mode,
            files: run.files,
            elapsed_ms: run.elapsed_ms,
          },
        });
      },
      wait.assertWaiting,
    );
    if (scoped !== undefined) return await scoped.read;
  }

  const needsChurn = opts.readsChurn ?? readsChurn(opts.scope ?? {});
  const started = performance.now();
  let watchDeadline: number | undefined;
  let refresh: IndexRefresh | null = null;
  const deferred = Symbol("watcher pending");
  for (;;) {
    if (watcherHasWork()) {
      watchDeadline ??= performance.now() + config.watchSyncTimeoutMs;
      await settleWatcher(watchDeadline);
    }

    let watcherPending = false;
    const result = await runCodemapIndexIfNeeded(
      async (db, context) => {
        wait.assertWaiting();
        watcherPending = watcherHasWork();
        if (watcherPending) return {};
        if (readIndexCoverage(db).coverage === "partial")
          return { mode: "full" };
        const check = await inspectIndex(db, context, needsChurn);
        wait.assertWaiting();
        return check;
      },
      (indexed) => {
        refresh = indexed ?? refresh;
        if (watcherPending || watcherHasWork()) {
          watchDeadline ??= performance.now() + config.watchSyncTimeoutMs;
          return deferred;
        }
        if (refresh === null || refresh.mode === "files") return read(null);
        const freshness = readCheapIndexFreshness();
        if (freshness === null) {
          throw new Error("Could not read the refreshed index.");
        }
        return read({
          ...freshness,
          auto_indexed: {
            mode: refresh.mode,
            files: refresh.indexed,
            elapsed_ms: Math.round(performance.now() - started),
          },
        });
      },
    );
    if (result !== deferred) return result;
  }
}

function planIsCovered(
  scope: PreparedQueryScope | undefined,
  remedy: "flag" | "config",
): boolean {
  const databasePath = getDatabasePath();
  if (!existsSync(databasePath)) return false;
  let coverage: IndexCoverage;
  let covered: string[] = [];
  try {
    const db = openReadonlyDb();
    try {
      coverage = readIndexCoverage(db);
      if (coverage.coverage === "partial") covered = readCoveredFiles(db);
    } finally {
      closeDb(db, { readonly: true });
    }
  } catch {
    return false;
  }
  if (coverage.coverage !== "partial") return false;
  const planFiles = scope === undefined ? undefined : scopedPlanFiles(scope);
  const coveredSet = new Set(covered);
  const uncovered =
    planFiles === undefined
      ? []
      : planFiles.filter((file) => !coveredSet.has(file));
  if (planFiles !== undefined && uncovered.length === 0) return true;
  throw uncoveredPlanRefusal(coverage, uncovered, remedy);
}

export function assertSchemaIsCurrent(databasePath: string): void {
  if (!existsSync(databasePath)) return;
  const db = openReadonlyDb();
  try {
    if (schemaNeedsRebuild(db)) {
      throw new Error(OLD_INDEX_MESSAGE);
    }
  } finally {
    closeDb(db, { readonly: true });
  }
}

function scopedPlanFiles(scope: PreparedQueryScope): string[] | undefined {
  if (!scopeCanBePartial(scope)) return undefined;
  try {
    const plan = buildQueryPlan({
      anchor: scope.anchor,
      params: scope.params,
      sql: scope.sql,
      plan: scope.plan,
      mentionsOnly: scope.mentionsOnly,
      autoIndex: false,
    });
    if (plan.mode !== "scoped") return undefined;
    scope.scannedGraph =
      plan.specifiers && scannedGraph(getCodemapConfig().root, plan.specifiers);
    return plan.files;
  } catch (error) {
    if (error instanceof PackageLoadError) throw error;
    return undefined;
  }
}

export function withQueryFreshness(
  payload: unknown,
  freshness: IndexFreshness | null,
): unknown {
  if (
    freshness !== null &&
    typeof payload === "object" &&
    payload !== null &&
    !Array.isArray(payload)
  ) {
    return { ...payload, index_freshness: freshness };
  }
  return payload;
}

export function reportQueryFreshness(freshness: IndexFreshness | null): void {
  const indexed = freshness?.auto_indexed;
  if (indexed !== undefined) {
    // eslint-disable-next-line no-console -- CLI status goes to stderr
    console.error(
      `Auto-indexed (${indexed.mode}) ${indexed.files} file(s) in ${indexed.elapsed_ms}ms.`,
    );
  } else if (freshness?.warning) {
    // eslint-disable-next-line no-console -- CLI status goes to stderr
    console.error(freshness.warning);
  }
  if (freshness?.coverage.coverage === "partial") {
    // eslint-disable-next-line no-console -- CLI status goes to stderr
    console.error(formatCoverageLine(freshness.coverage));
  }
}

export function formatCoverageLine(coverage: IndexCoverage): string {
  const ratio = `${coverage.indexed_files} of ${coverage.include_set_files} files`;
  return `Index coverage: ${coverage.coverage} — ${ratio} indexed${scopedTo(coverage)}.`;
}
