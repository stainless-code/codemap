import { existsSync } from "node:fs";

import { closeDb, openReadonlyDb, schemaNeedsRebuild } from "../db";
import type { CodemapDatabase } from "../db";
import { PackageLoadError } from "../lazy-packages";
import { getCodemapConfig, getDatabasePath } from "../runtime";
import { scannedGraph } from "./import-scan";
import type { IndexCoverage } from "./index-coverage";
import { readCoveredFiles, readIndexCoverage } from "./index-coverage";
import { runtimeIndexContext } from "./index-engine";
import {
  computeIndexFreshness,
  readCheapIndexFreshness,
} from "./index-freshness";
import type { IndexFreshness } from "./index-freshness";
import {
  OLD_INDEX_MESSAGE,
  uncoveredPlanRefusal,
  withCompleteIndex,
} from "./index-guard";
import { inspectIndex } from "./index-inspection";
import { buildQueryPlan } from "./query-planner";
import { runCodemapIndexIfNeeded } from "./run-index";
import {
  readsChurn,
  runScopedIndexQuery,
  scopeCanBePartial,
} from "./scoped-index";
import type { PreparedQueryScope } from "./scoped-index";
import { withinIndexWait, withOneIndexWait } from "./server-indexing";
import type { IndexWait } from "./server-indexing";
import type { IndexRefresh } from "./types";
import {
  awaitSeenChanges,
  drainWatchSync,
  getWatchSyncState,
  isIndexFreshForCall,
} from "./watcher";

/**
 * What the run is anchored on, when the caller knows. A recipe run passes its
 * anchor and bound params so the planner can index only the files it reads;
 * ad-hoc SQL omits it and always takes the full-index path.
 */
export interface PreparedQueryOptions {
  noAutoIndex?: boolean | undefined;
  scope?: PreparedQueryScope | undefined;
  label?: string | undefined;
  /**
   * `false` lets a commit that changes no indexed file pass without a look at
   * the Git history. Without it the SQL of `scope` decides.
   */
  readsChurn?: boolean | undefined;
}

function watcherHasWork(): boolean {
  const sync = getWatchSyncState();
  return sync.reindex_in_flight || sync.pending_paths > 0;
}

/**
 * Run `read` against a fresh index, at most once. Retries happen only before
 * the callback: it may print rows or write a baseline, so replaying it would
 * duplicate output and side effects. Watcher contention and a refresh that
 * landed after the callback are handled by the next query, not by a retry.
 *
 * With a recipe `scope` and no usable index, the run is answered from a scoped
 * index: exactly the files the planner names are indexed as one increment of
 * the persistent index, and the result carries partial coverage. An existing
 * full index keeps the ordinary incremental refresh.
 *
 * In a server the wait has a limit. A refresh that already runs then goes on,
 * but a call nobody waits for any more starts no write and never calls `read`.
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

/**
 * {@link readPreparedQuery} for lookups (`show`, `impact`, `context`, …). They
 * trust a running watcher instead of checking the whole project themselves, and
 * say that the index is outdated when they may not refresh it.
 *
 * A lookup that reads `file_churn` has to say so with `needsChurn`.
 */
export async function readFreshLookup<T>(
  label: string,
  read: (freshness: IndexFreshness | null) => T | Promise<T>,
  scope?: PreparedQueryScope,
  needsChurn = false,
): Promise<T> {
  const { autoIndex, databasePath } = getCodemapConfig();
  if (databasePath === ":memory:") return read(null);
  return withOneIndexWait(async () => {
    if (isIndexFreshForCall()) {
      await withinIndexWait(async () => {
        await awaitSeenChanges();
        await settleWatcher();
      });
    }
    // Asked again, because the update it waited for can have failed.
    if (isIndexFreshForCall()) {
      return withCompleteIndex(label, () => read(null));
    }
    if (autoIndex) {
      return readPreparedQuery(read, { label, scope, readsChurn: needsChurn });
    }
    return withCompleteIndex(label, async () =>
      read(await readCheckedFreshness(needsChurn)),
    );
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

/** Freshness with the check a refresh makes, for a run that may not refresh. */
export async function checkIndexFreshness(
  db: CodemapDatabase,
  results: string,
  needsChurn = true,
): Promise<IndexFreshness> {
  const { mode } = await inspectIndex(db, runtimeIndexContext(), needsChurn);
  const wouldRefresh = mode !== undefined;
  const cheap = computeIndexFreshness(db);
  if (!wouldRefresh && !cheap.pending_sync) {
    // The refresh decision says the index is current; a commit-only drift
    // stamp is not evidence that an answer is old.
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

/** Wait for the changes a watcher already queued. */
async function settleWatcher(
  deadline = performance.now() + getCodemapConfig().watchSyncTimeoutMs,
): Promise<void> {
  if (!watcherHasWork()) return;
  await drainWatchSync(deadline - performance.now());
  if (watcherHasWork()) {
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
    // Nothing may be written, so a partial index answers only a run whose own
    // plan it already covers; every other run goes through the guard, which
    // refuses with the `codemap --full` hint. `allowUpgrade: false` closes the
    // race where the index turned partial between this probe and the guard:
    // the flag promises no writes, not a rebuild.
    const allowPartial = planIsCovered(
      opts.scope,
      opts.noAutoIndex === true ? "flag" : "config",
    );
    return await withCompleteIndex<T>(
      opts.label ?? "This query",
      () => {
        assertSchemaIsCurrent(config.databasePath);
        // An allowed run on a partial index still reports what it covers: the
        // partial answer stays visible instead of looking like the whole tree.
        return allowPartial ? read(readCheapIndexFreshness()) : read(null);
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
        // A partial index must never answer a run the scoped path declined
        // (a whole-repo recipe, or a plan the planner cannot scope). Trust the
        // coverage marker over the commit stamp: only a full rebuild covers
        // the tree. This is the whole-index guard's upgrade done inside the
        // slot this loop already holds — the guard cannot wrap this loop
        // without nesting the index queue.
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

/**
 * Whether a run with automatic indexing off may read from a partial index: only
 * when the index covers every file the run's plan names, which is what makes
 * `{ allowPartial: true }` honest at the guard. A partial index answered
 * outside its coverage returns empty or incomplete rows with exit code 0, so
 * anything else refuses here — with the uncovered files named, which only this
 * caller can work out.
 */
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
    // An unreadable index is reported by the query path itself.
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

/** Refuse an index older than this build before any run reads it. */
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

/** The files a scoped plan names, or `undefined` when the run is whole-repo. */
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

/** One line naming how much of the repo a partial index covers, and for what. */
export function formatCoverageLine(coverage: IndexCoverage): string {
  const ratio = `${coverage.indexed_files} of ${coverage.include_set_files} files`;
  const anchors =
    coverage.anchors.length > 0
      ? ` (scoped to ${coverage.anchors.join(", ")})`
      : "";
  return `Index coverage: ${coverage.coverage} — ${ratio} indexed${anchors}.`;
}
