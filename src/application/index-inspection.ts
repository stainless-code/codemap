import { getMeta, schemaNeedsRebuild } from "../db";
import type { CodemapDatabase } from "../db";
import { readGitTree, startGitTree } from "./git-tree";
import type { GitTree } from "./git-tree";
import {
  getChangedFiles,
  getCurrentCommit,
  lookAtIndexedFiles,
  runtimeIndexContext,
} from "./index-engine";
import type {
  ChangedFiles,
  IndexContext,
  IndexedFilesLook,
} from "./index-engine";
import {
  computeIndexFingerprint,
  computeResolverInputFingerprint,
  readIndexFingerprint,
} from "./index-fingerprint";
import type { IndexFingerprint } from "./index-fingerprint";
import {
  haveClonesSettingsChanged,
  isConfiguredAnew,
  withIndexSettings,
} from "./index-settings";

/** What a check read from the disk, so that the run after it need not again. */
export interface IndexSnapshot {
  /** Before the first file was looked at. */
  listedAt: number;
  tree: GitTree | undefined;
  resolverInputs: string;
  fingerprint: IndexFingerprint;
  changes: ChangedFiles;
}

/** The run that brings the index up to date; without `mode` it already is. */
export interface IndexCheck {
  mode?: "full" | "incremental";
  /** The run may leave `file_churn` behind: this answer doesn't read it. */
  skipChurn?: boolean;
  snapshot?: IndexSnapshot;
}

/** Whether a refresh can only be a full rebuild, whatever changed on disk. */
export async function needsFullRebuild(
  db: CodemapDatabase,
  context: IndexContext,
): Promise<boolean> {
  const config = readUsableConfig(db, context);
  if (config === undefined) return true;
  const tree = hasCommit(db)
    ? (await startGitTree(config, () => {})).tree
    : undefined;
  return inspectInputs(db, config, tree) === undefined;
}

/**
 * Git runs beside the look at the files; each takes about half of a check.
 *
 * @param readsChurn - `false` for an answer that doesn't read `file_churn`. A
 * commit of files that the index already knows changes nothing else.
 */
export async function inspectIndex(
  db: CodemapDatabase,
  context: IndexContext,
  readsChurn = true,
): Promise<IndexCheck> {
  const listedAt = Date.now();
  const config = readUsableConfig(db, context);
  if (config === undefined) return { mode: "full" };
  const look = (): IndexedFilesLook | undefined => {
    try {
      return lookAtIndexedFiles(db, config);
    } catch {
      // An index without its tables: the check below says what follows from it.
      return undefined;
    }
  };
  const { tree, seen } = hasCommit(db)
    ? await startGitTree(config, look)
    : { tree: undefined, seen: look() };
  return inspectChanges(db, config, listedAt, tree, seen, readsChurn);
}

/** Without a commit there may be no Git work tree, and a walk has to do. */
function hasCommit(db: CodemapDatabase): boolean {
  return getMeta(db, "last_indexed_commit") !== "";
}

/** `undefined` when only a full rebuild can bring the index up to date. */
function readUsableConfig(
  db: CodemapDatabase,
  context: IndexContext,
): IndexContext["config"] | undefined {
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
  return haveClonesSettingsChanged(db, config) ? undefined : config;
}

/** `undefined` when only a full rebuild can bring the index up to date. */
function inspectInputs(
  db: CodemapDatabase,
  config: IndexContext["config"],
  tree: GitTree | undefined,
) {
  const previous = readIndexFingerprint(db);
  const resolverInputs = computeResolverInputFingerprint(config, tree);
  const head = tree?.head ?? getCurrentCommit(config.root);
  const current = computeIndexFingerprint(config, head, resolverInputs);
  // Resolver inputs — the configured tsconfig, every file it `extends`, and
  // every in-root and ancestor package.json — live in `extraction`. Any refresh
  // re-syncs the module resolver from that same snapshot before resolving
  // imports, so the `resolved_path` values match the fingerprint that is
  // persisted.
  if (previous?.extraction !== current.extraction) return undefined;
  return { previous, current, resolverInputs, head };
}

function inspectChanges(
  db: CodemapDatabase,
  config: IndexContext["config"],
  listedAt: number,
  tree: GitTree | undefined,
  look?: IndexedFilesLook,
  readsChurn = true,
): IndexCheck {
  const inputs = inspectInputs(db, config, tree);
  if (inputs === undefined) return { mode: "full" };
  const { previous, current, resolverInputs, head } = inputs;

  const changes = getChangedFiles(db, config, tree, look);
  if (changes === null) return { mode: "full" };
  const isBehind =
    haveFilesChanged(changes) ||
    isConfiguredAnew(db, config) ||
    previous.boundaries !== current.boundaries ||
    previous.rules !== current.rules;
  const isChurnBehind = previous.churn !== current.churn;
  // The new commit is recorded, so that the next check need not ask for its diff.
  const hasMoved = getMeta(db, "last_indexed_commit") !== head;
  if (!isBehind && !(isChurnBehind && (readsChurn || hasMoved))) return {};
  return {
    mode: "incremental",
    skipChurn: !readsChurn,
    snapshot: {
      listedAt,
      tree,
      resolverInputs,
      fingerprint: current,
      changes,
    },
  };
}

function haveFilesChanged({ changed, deleted }: ChangedFiles): boolean {
  return changed.length > 0 || deleted.length > 0;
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
    const listedAt = Date.now();
    const config = readUsableConfig(db, context);
    if (config === undefined) return "stale";
    const tree = hasCommit(db) ? readGitTree(config) : undefined;
    const check = inspectChanges(db, config, listedAt, tree);
    if (check.mode === undefined) return "current";
    const { snapshot } = check;
    return snapshot === undefined || haveFilesChanged(snapshot.changes)
      ? "stale"
      : "inputs-only";
  } catch {
    // A probe that cannot complete is not evidence of freshness.
    return "stale";
  }
}
