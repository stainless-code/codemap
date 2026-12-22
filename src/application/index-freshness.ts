import { closeDb, openReadonlyDb } from "../db";
import type { CodemapDatabase } from "../db";
import { countParseErrorFiles, getMeta } from "../db";
import { isEphemeralMode } from "../runtime";
import { openCodemapDatabase } from "../sqlite-db";
import { readIndexCoverage } from "./index-coverage";
import type { IndexCoverage } from "./index-coverage";
import { getChangedFiles, getCurrentCommit } from "./index-engine";
import { readResolutionCoverage } from "./resolution-coverage";
import type { ResolutionCoverage } from "./resolution-coverage";
import { getWatchSyncState, isWatchActive } from "./watcher";

/**
 * Index-level freshness metadata for agent transports. Complements per-file
 * `validate` / snippet `stale` — answers "is the whole index behind the
 * checkout?" not "did this one file drift?".
 */
export interface IndexFreshness {
  auto_indexed?: {
    /**
     * `scoped` is the scoped-index path (#304): only the files a recipe's plan
     * needed were indexed, so the result carries `coverage: "partial"`.
     */
    mode: "full" | "incremental" | "scoped";
    files: number;
    elapsed_ms: number;
  };
  /**
   * Whether the index holds the whole tree or only the files scoped plans
   * covered, with the counts that make the difference visible.
   */
  coverage: IndexCoverage;
  parse_error_files: number;
  head_commit: string | null;
  last_indexed_commit: string | null;
  commit_drift: boolean;
  watch_active: boolean;
  pending_sync: boolean;
  pending_paths: number;
  reindex_in_flight: boolean;
  disk_ahead_of_index?: boolean;
  unindexed_change_count?: number;
  history_incompatible?: boolean;
  /**
   * Import resolution coverage at the last index run. Empty `impact` /
   * `affected` / `trace` results warn when the unresolved ratio is high.
   */
  resolution_coverage?: ResolutionCoverage;
  warning: string | null;
}

export interface ComputeIndexFreshnessOpts {
  /** Runs `getChangedFiles` (git subprocess). Default false — use on `context`. */
  include_disk_drift?: boolean;
}

/**
 * Compute cheap + optional disk-drift freshness signals from an open DB.
 * Pure over DB + module-level watcher state + git subprocesses when opted in.
 */
export function computeIndexFreshness(
  db: CodemapDatabase,
  opts: ComputeIndexFreshnessOpts = {},
): IndexFreshness {
  const lastIndexed = getMeta(db, "last_indexed_commit") ?? null;
  const headRaw = readHeadCommit();
  const headCommit = headRaw === "" ? null : headRaw;

  const watchActive = isWatchActive();
  const sync = getWatchSyncState();
  const pendingSync = sync.pending_paths > 0 || sync.reindex_in_flight === true;

  const commitDrift =
    headCommit !== null && lastIndexed !== null && headCommit !== lastIndexed;

  const freshness: IndexFreshness = {
    coverage: readIndexCoverage(db),
    parse_error_files: countParseErrorFiles(db),
    head_commit: headCommit,
    last_indexed_commit: lastIndexed,
    commit_drift: commitDrift,
    watch_active: watchActive,
    pending_sync: pendingSync,
    pending_paths: sync.pending_paths,
    reindex_in_flight: sync.reindex_in_flight,
    warning: null,
  };

  if (opts.include_disk_drift === true) {
    if (lastIndexed === null) {
      freshness.disk_ahead_of_index = true;
      freshness.unindexed_change_count = undefined;
      freshness.history_incompatible = false;
    } else {
      const drift = readDiskDrift(db);
      if (drift !== undefined) {
        freshness.disk_ahead_of_index = drift.disk_ahead_of_index;
        freshness.unindexed_change_count = drift.unindexed_change_count;
        freshness.history_incompatible = drift.history_incompatible;
      }
    }
  }

  freshness.warning = buildFreshnessWarning(freshness, lastIndexed);
  freshness.resolution_coverage = readResolutionCoverage(db);
  return freshness;
}

function readHeadCommit(): string {
  try {
    return getCurrentCommit();
  } catch {
    return "";
  }
}

function readDiskDrift(db: CodemapDatabase):
  | {
      disk_ahead_of_index: boolean;
      unindexed_change_count: number;
      history_incompatible: boolean;
    }
  | undefined {
  try {
    const changed = getChangedFiles(db);
    if (changed === null) {
      return {
        disk_ahead_of_index: true,
        unindexed_change_count: 0,
        history_incompatible: true,
      };
    }
    const count = changed.changed.length + changed.deleted.length;
    return {
      disk_ahead_of_index: count > 0,
      unindexed_change_count: count,
      history_incompatible: false,
    };
  } catch {
    return undefined;
  }
}

function buildFreshnessWarning(
  f: IndexFreshness,
  lastIndexed: string | null,
): string | null {
  if (f.pending_sync) {
    const n = f.pending_paths;
    if (n > 0) {
      return `Index sync pending — ${n} file(s) queued; query results may not reflect the latest edits yet.`;
    }
    return "Index reindex in progress; query results may not reflect the latest edits yet.";
  }
  if (f.coverage.coverage === "partial") {
    // A scoped index never claims the tree, so "no indexed commit" would be the
    // wrong explanation. Say what is covered instead.
    const shown = f.coverage.anchors.slice(0, 3).join(", ");
    const more =
      f.coverage.anchors.length > 3
        ? ` and ${f.coverage.anchors.length - 3} more`
        : "";
    const anchors =
      f.coverage.anchors.length > 0 ? ` scoped to ${shown}${more};` : "";
    return `Index coverage is partial — ${f.coverage.indexed_files} of ${f.coverage.include_set_files} files indexed;${anchors} run \`codemap\` for a full index before trusting a whole-repo answer.`;
  }
  if (f.history_incompatible === true) {
    return "Git history is incompatible with the indexed commit; run `codemap --full` to rebuild.";
  }
  if (lastIndexed === null) {
    return "No indexed commit recorded; run `codemap` to build the index.";
  }
  if (f.commit_drift) {
    return `Index was built at ${f.last_indexed_commit?.slice(0, 7) ?? "?"} but HEAD is ${f.head_commit?.slice(0, 7) ?? "?"}; run \`codemap\` to catch up.`;
  }
  if (f.disk_ahead_of_index === true) {
    const n = f.unindexed_change_count ?? 0;
    if (n > 0) {
      return `Working tree has ${n} unindexed change(s); run \`codemap\` or enable watch before trusting structural queries.`;
    }
    return "Working tree may be ahead of the index; run `codemap` before trusting structural queries.";
  }
  return null;
}

/** Prefix for the MCP secondary content block carrying cheap freshness metadata. */
export const INDEX_FRESHNESS_MCP_PREFIX = "@codemap/index_freshness\n";

/**
 * Read freshness from the live index DB. Returns null when unavailable.
 * Default is cheap mode (no disk-drift git walk) — pass `{ include_disk_drift: true }`
 * for boot-time / `context` diagnostics.
 */
export function readIndexFreshness(
  opts: ComputeIndexFreshnessOpts = {},
): IndexFreshness | null {
  try {
    // Ephemeral runs have one in-memory handle. Read it through the same guard
    // the other read paths use (`openReadonlyDb` throws when the handle holds
    // no complete index) instead of opening the configured `:memory:` path a
    // second time, which would describe a fresh empty database. An unbuilt or
    // mid-rebuild handle therefore reports "no freshness" rather than fresh
    // numbers from partial rows.
    const db = isEphemeralMode()
      ? openReadonlyDb()
      : openCodemapDatabase(undefined, true);
    try {
      return computeIndexFreshness(db, opts);
    } finally {
      closeDb(db, { readonly: true });
    }
  } catch {
    return null;
  }
}

/** Cheap per-tool freshness — no disk-drift git walk. */
export function readCheapIndexFreshness(): IndexFreshness | null {
  return readIndexFreshness();
}

/**
 * Freshness for MCP/HTTP JSON tool wrappers. Reuses embedded
 * `index_freshness` from `context` (avoids a second DB open).
 */
export function resolveTransportIndexFreshness(
  payload: unknown,
): IndexFreshness | null {
  if (
    payload !== null &&
    typeof payload === "object" &&
    !Array.isArray(payload) &&
    "index_freshness" in payload
  ) {
    const embedded = (payload as { index_freshness?: unknown }).index_freshness;
    if (embedded !== null && typeof embedded === "object") {
      return embedded as IndexFreshness;
    }
  }
  return readCheapIndexFreshness();
}

/**
 * One-line stderr warning when freshness concerns remain after boot / prime.
 * Used by `codemap mcp` and `codemap serve` only — stdout stays JSON-RPC clean.
 */
export function warnIndexFreshnessToStderr(
  label: string,
  opts: ComputeIndexFreshnessOpts = { include_disk_drift: true },
): void {
  const freshness = readIndexFreshness(opts);
  if (freshness?.warning === null || freshness?.warning === undefined) return;
  // eslint-disable-next-line no-console -- intentional bootstrap warning on stderr
  console.error(`${label}: ${freshness.warning}`);
}

export function formatIndexFreshnessMcpBlock(
  freshness: IndexFreshness,
): string {
  return INDEX_FRESHNESS_MCP_PREFIX + JSON.stringify(freshness);
}

/**
 * Merge `index_freshness` into JSON object tool payloads. Array payloads stay
 * verbatim — MCP attaches {@link formatIndexFreshnessMcpBlock} as a second block.
 * Skips when the payload already carries freshness (`context` tool).
 */
export function mergeIndexFreshnessIntoJsonPayload(
  payload: unknown,
  freshness: IndexFreshness | null,
): unknown {
  if (freshness === null) return payload;
  if (Array.isArray(payload)) return payload;
  if (
    payload !== null &&
    typeof payload === "object" &&
    "index_freshness" in payload
  ) {
    return payload;
  }
  if (payload !== null && typeof payload === "object") {
    return {
      ...(payload as Record<string, unknown>),
      index_freshness: freshness,
    };
  }
  return { result: payload, index_freshness: freshness };
}

export function jsonPayloadNeedsMcpFreshnessBlock(payload: unknown): boolean {
  return Array.isArray(payload);
}
