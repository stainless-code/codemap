import { existsSync } from "node:fs";

import { closeDb, getMeta, openReadonlyDb, schemaNeedsRebuild } from "../db";
import type { CodemapDatabase } from "../db";
import { getCodemapConfig } from "../runtime";
import {
  getChangedFiles,
  getCurrentCommit,
  runtimeIndexContext,
} from "./index-engine";
import type { IndexContext } from "./index-engine";
import {
  computeIndexFingerprint,
  readIndexFingerprint,
} from "./index-fingerprint";
import { readCheapIndexFreshness } from "./index-freshness";
import type { IndexFreshness } from "./index-freshness";
import { runCodemapIndexIfNeeded } from "./run-index";
import type { IndexResult } from "./types";
import { drainWatchSync, getWatchSyncState } from "./watcher";

function inspectIndex(
  db: CodemapDatabase,
  { config }: IndexContext,
): "full" | "incremental" | undefined {
  if (
    schemaNeedsRebuild(db) ||
    !db
      .query(
        "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'meta'",
      )
      .get() ||
    getMeta(db, "schema_version") === undefined ||
    getMeta(db, "last_indexed_commit") === undefined
  ) {
    return "full";
  }

  const previous = readIndexFingerprint(db);
  const current = computeIndexFingerprint(
    config,
    getCurrentCommit(config.root),
  );
  // Resolver inputs — the configured tsconfig, every file it `extends`, and
  // every in-root and ancestor package.json — live in `extraction`. Any refresh
  // re-syncs the module resolver from that same snapshot before resolving
  // imports, so the `resolved_path` values match the fingerprint that is
  // persisted.
  if (previous?.extraction !== current.extraction) return "full";

  const diff = getChangedFiles(db, config);
  if (diff === null) return "full";
  if (
    previous.boundaries !== current.boundaries ||
    previous.rules !== current.rules ||
    previous.churn !== current.churn ||
    diff.changed.length > 0 ||
    diff.deleted.length > 0
  ) {
    return "incremental";
  }
}

/**
 * Freshness verdict for a read-only preview over an already-open index.
 *
 * A preview must not write, so it cannot refresh. `stale` means the index is
 * behind by additions or input changes: a run would refill those rows, and a
 * scoped index built from the stale file set would miss them. A deletion is
 * stale too: a refresh re-resolves unchanged importers of a deleted file, so
 * their edges can move to files the stale index never links. `inputs-only`
 * means no file was added, changed or deleted, only derived-table inputs such
 * as churn or boundaries. A refreshed run only rewrites those rows, so the
 * preview may keep using the index and still be a superset of what the run
 * reads.
 */
export type PlanIndexFreshness = "current" | "inputs-only" | "stale";

/** See {@link PlanIndexFreshness}. Reuses the query path's freshness checks. */
export function inspectPlanIndex(
  db: CodemapDatabase,
  context: IndexContext = runtimeIndexContext(),
): PlanIndexFreshness {
  try {
    const mode = inspectIndex(db, context);
    if (mode === undefined) return "current";
    if (mode === "full") return "stale";
    const diff = getChangedFiles(db, context.config);
    if (diff === null || diff.changed.length > 0 || diff.deleted.length > 0) {
      return "stale";
    }
    return "inputs-only";
  } catch {
    // A probe that cannot complete is not evidence of freshness.
    return "stale";
  }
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
 */
export async function readPreparedQuery<T>(
  read: (freshness: IndexFreshness | null) => T,
  noAutoIndex?: boolean,
): Promise<T> {
  const config = getCodemapConfig();
  if (config.databasePath === ":memory:") return read(null);
  if (noAutoIndex === true || !config.autoIndex) {
    if (existsSync(config.databasePath)) {
      const db = openReadonlyDb();
      try {
        if (schemaNeedsRebuild(db)) {
          throw new Error(
            "The index is from an older build. Run `codemap --full`.",
          );
        }
      } finally {
        closeDb(db, { readonly: true });
      }
    }
    return read(null);
  }
  const started = performance.now();
  let watchDeadline: number | undefined;
  let refresh: IndexResult | null = null;
  const deferred = Symbol("watcher pending");
  for (;;) {
    if (watcherHasWork()) {
      watchDeadline ??= performance.now() + config.watchSyncTimeoutMs;
      await drainWatchSync(watchDeadline - performance.now());
      if (watcherHasWork()) {
        throw new Error(
          `Timed out waiting for index sync after ${config.watchSyncTimeoutMs} ms. Retry after the watcher finishes.`,
        );
      }
    }

    let watcherPending = false;
    const result = await runCodemapIndexIfNeeded(
      (db, context) => {
        watcherPending = watcherHasWork();
        return watcherPending ? undefined : inspectIndex(db, context);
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
}
