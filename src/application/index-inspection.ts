import { getMeta, schemaNeedsRebuild } from "../db";
import type { CodemapDatabase } from "../db";
import { readGitTree } from "./git-tree";
import {
  getChangedFiles,
  getCurrentCommit,
  runtimeIndexContext,
} from "./index-engine";
import type { IndexContext } from "./index-engine";
import {
  computeIndexFingerprint,
  computeResolverInputFingerprint,
  readIndexFingerprint,
} from "./index-fingerprint";
import {
  haveClonesSettingsChanged,
  isConfiguredAnew,
  withIndexSettings,
} from "./index-settings";

/** Whether a refresh can only be a full rebuild, whatever changed on disk. */
export function needsFullRebuild(
  db: CodemapDatabase,
  context: IndexContext,
): boolean {
  return inspectInputs(db, context) === undefined;
}

export function inspectIndex(
  db: CodemapDatabase,
  context: IndexContext,
): "full" | "incremental" | undefined {
  return inspectChanges(db, context).mode;
}

/** `undefined` when only a full rebuild can bring the index up to date. */
function inspectInputs(db: CodemapDatabase, context: IndexContext) {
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
    return undefined;
  }

  const { config } = withIndexSettings(db, context);
  if (haveClonesSettingsChanged(db, config)) return undefined;
  const previous = readIndexFingerprint(db);
  const tree =
    getMeta(db, "last_indexed_commit") === "" ? undefined : readGitTree(config);
  const current = computeIndexFingerprint(
    config,
    tree?.head ?? getCurrentCommit(config.root),
    computeResolverInputFingerprint(config, tree),
  );
  // Resolver inputs — the configured tsconfig, every file it `extends`, and
  // every in-root and ancestor package.json — live in `extraction`. Any refresh
  // re-syncs the module resolver from that same snapshot before resolving
  // imports, so the `resolved_path` values match the fingerprint that is
  // persisted.
  if (previous?.extraction !== current.extraction) return undefined;
  return {
    previous,
    current,
    tree,
    isConfiguredAnew: isConfiguredAnew(db, config),
  };
}

function inspectChanges(
  db: CodemapDatabase,
  context: IndexContext,
): { mode?: "full" | "incremental"; filesChanged?: boolean } {
  const inputs = inspectInputs(db, context);
  if (inputs === undefined) return { mode: "full" };
  const { previous, current, tree } = inputs;

  const diff = getChangedFiles(db, context.config, tree);
  if (diff === null) return { mode: "full" };
  const filesChanged = diff.changed.length > 0 || diff.deleted.length > 0;
  if (
    filesChanged ||
    inputs.isConfiguredAnew ||
    previous.boundaries !== current.boundaries ||
    previous.rules !== current.rules ||
    previous.churn !== current.churn
  ) {
    return { mode: "incremental", filesChanged };
  }
  return {};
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
    const { mode, filesChanged } = inspectChanges(db, context);
    if (mode === undefined) return "current";
    return mode === "full" || filesChanged ? "stale" : "inputs-only";
  } catch {
    // A probe that cannot complete is not evidence of freshness.
    return "stale";
  }
}
