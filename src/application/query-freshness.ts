import { existsSync } from "node:fs";

import { closeDb, getMeta, openReadonlyDb } from "../db";
import { getCodemapConfig } from "../runtime";
import {
  computeIndexFreshness,
  readCheapIndexFreshness,
} from "./index-freshness";
import type { IndexFreshness } from "./index-freshness";
import { runCodemapIndexIfNeeded } from "./run-index";
import { getWatchSyncState } from "./watcher";

function inspectIndex(path: string): "full" | "incremental" | undefined {
  if (!existsSync(path)) return "full";
  const db = openReadonlyDb();
  try {
    const meta = db
      .query(
        "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'meta'",
      )
      .get();
    if (
      meta === null ||
      meta === undefined ||
      getMeta(db, "last_indexed_commit") === undefined
    ) {
      return "full";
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
  if (
    noAutoIndex === true ||
    !config.autoIndex ||
    config.databasePath === ":memory:"
  )
    return null;
  const started = performance.now();
  const result = watcherHasWork()
    ? null
    : await runCodemapIndexIfNeeded(() =>
        watcherHasWork() ? undefined : inspectIndex(config.databasePath),
      );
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
  if (watcherHasWork()) {
    const freshness = readCheapIndexFreshness();
    if (freshness === null)
      throw new Error(
        "Index sync is pending. Retry after the watcher finishes.",
      );
    return freshness;
  }
  return null;
}

export function withQueryFreshness(
  payload: unknown,
  freshness: IndexFreshness | null,
): unknown {
  if (freshness === null) return payload;
  if (Array.isArray(payload))
    return { rows: payload, index_freshness: freshness };
  if (typeof payload === "object" && payload !== null)
    return { ...payload, index_freshness: freshness };
  return { result: payload, index_freshness: freshness };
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
