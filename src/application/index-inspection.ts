import { getMeta, schemaNeedsRebuild } from "../db";
import type { CodemapDatabase } from "../db";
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

/** Whether a refresh can only be a full rebuild, whatever changed on disk. */
export function needsFullRebuild(
  db: CodemapDatabase,
  { config }: IndexContext,
  current = computeIndexFingerprint(config, ""),
): boolean {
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
    return true;
  }
  // Resolver inputs — the configured tsconfig, every file it `extends`, and
  // every in-root and ancestor package.json — live in `extraction`. Any refresh
  // re-syncs the module resolver from that same snapshot before resolving
  // imports, so the `resolved_path` values match the fingerprint that is
  // persisted.
  return readIndexFingerprint(db)?.extraction !== current.extraction;
}

export function inspectIndex(
  db: CodemapDatabase,
  context: IndexContext,
): "full" | "incremental" | undefined {
  const { config } = context;
  const current = computeIndexFingerprint(
    config,
    getCurrentCommit(config.root),
  );
  if (needsFullRebuild(db, context, current)) return "full";

  const previous = readIndexFingerprint(db)!;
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
