import { existsSync } from "node:fs";

import type { ResolvedCodemapConfig } from "../config";
import {
  closeDb,
  getMeta,
  META_CHURN_CONFIG_FINGERPRINT,
  META_FTS5_ENABLED_KEY,
  openReadonlyDb,
  schemaNeedsRebuild,
} from "../db";
import { getCodemapConfig } from "../runtime";
import { churnConfigFingerprint } from "./churn-ingest";
import {
  computeIndexFreshness,
  readCheapIndexFreshness,
} from "./index-freshness";
import type { IndexFreshness } from "./index-freshness";
import { runCodemapIndexIfNeeded } from "./run-index";
import { drainWatchSync, getWatchSyncState } from "./watcher";

function inspectIndex(
  config: ResolvedCodemapConfig,
): "full" | "incremental" | undefined {
  if (!existsSync(config.databasePath)) return "full";
  const db = openReadonlyDb();
  try {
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
    const fts5Enabled = getMeta(db, META_FTS5_ENABLED_KEY) === "1";
    if (fts5Enabled !== config.fts5) return "full";

    const churnFingerprint = getMeta(db, META_CHURN_CONFIG_FINGERPRINT);
    if (
      config.churn.file === null &&
      churnFingerprint !== undefined &&
      churnFingerprint !==
        churnConfigFingerprint(config.churn.halfLifeDays, config.churn.since)
    ) {
      return "incremental";
    }

    const freshness = computeIndexFreshness(db, { include_disk_drift: true });
    return freshness.disk_ahead_of_index === true ? "incremental" : undefined;
  } finally {
    closeDb(db, { readonly: true });
  }
}

function watcherHasWork(): boolean {
  const sync = getWatchSyncState();
  return sync.reindex_in_flight || sync.pending_paths > 0;
}

export async function prepareQueryIndex(
  noAutoIndex?: boolean,
): Promise<IndexFreshness | null> {
  const config = getCodemapConfig();
  if (config.databasePath === ":memory:") return null;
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
    return null;
  }
  const started = performance.now();
  let watchDeadline: number | undefined;
  let result = null;
  let deferredToWatcher: boolean;
  do {
    if (watcherHasWork()) {
      watchDeadline ??= performance.now() + config.watchSyncTimeoutMs;
      await drainWatchSync(watchDeadline - performance.now());
      if (watcherHasWork()) {
        throw new Error(
          `Timed out waiting for index sync after ${config.watchSyncTimeoutMs} ms. Retry after the watcher finishes.`,
        );
      }
    }

    deferredToWatcher = false;
    const refresh = await runCodemapIndexIfNeeded(() => {
      if (!watcherHasWork()) return inspectIndex(config);
      deferredToWatcher = true;
      watchDeadline ??= performance.now() + config.watchSyncTimeoutMs;
      return undefined;
    });
    result = refresh ?? result;
  } while (deferredToWatcher || watcherHasWork());

  if (result !== null && result.mode !== "files") {
    const freshness = readCheapIndexFreshness();
    if (freshness === null)
      throw new Error("Could not read the refreshed index.");
    return {
      ...freshness,
      auto_indexed: {
        mode: result.mode,
        files: result.indexed,
        elapsed_ms: Math.round(performance.now() - started),
      },
    };
  }
  return null;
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
