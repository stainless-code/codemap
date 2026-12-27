import { getMeta, schemaNeedsRebuild } from "../db";
import type { CodemapDatabase } from "../db";
import { readGitTree, startGitTree } from "./git-tree";
import type { GitTree } from "./git-tree";
import {
  getChangedFiles,
  isMovedIndex,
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
  canUpdate,
  readIndexFingerprint,
  readIndexInputs,
  readTrackedManifests,
} from "./index-fingerprint";
import type { IndexFingerprint, ResolverInputs } from "./index-fingerprint";
import {
  haveClonesSettingsChanged,
  isConfiguredAnew,
  withIndexSettings,
} from "./index-settings";
import { isNewIndexFaster } from "./new-index-choice";

export interface IndexSnapshot {
  listedAt: number;
  tree: GitTree | undefined;
  resolverInputs: ResolverInputs;
  fingerprint: IndexFingerprint;
  changes: ChangedFiles;
}

export interface IndexCheck {
  mode?: "full" | "incremental";
  skipChurn?: boolean;
  snapshot?: IndexSnapshot;
}

export async function needsFullRebuild(
  db: CodemapDatabase,
  context: IndexContext,
): Promise<boolean> {
  const usable = readUsableContext(db, context);
  if (usable === undefined) return true;
  const tree = hasCommit(db)
    ? (await startGitTree(usable.config, () => {})).tree
    : undefined;
  return inspectInputs(db, usable, tree) === undefined;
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
  const usable = readUsableContext(db, context);
  if (usable === undefined) return { mode: "full" };
  const { config } = usable;
  const look = (): IndexedFilesLook | undefined => {
    try {
      return lookAtIndexedFiles(db, config);
    } catch {
      return undefined;
    }
  };
  const { tree, seen } = hasCommit(db)
    ? await startGitTree(config, look)
    : { tree: undefined, seen: look() };
  return inspectChanges(db, usable, listedAt, tree, seen, readsChurn);
}

function hasCommit(db: CodemapDatabase): boolean {
  return getMeta(db, "last_indexed_commit") !== "";
}

function readUsableContext(
  db: CodemapDatabase,
  given: IndexContext,
): IndexContext | undefined {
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

  const context = withIndexSettings(db, given);
  return haveClonesSettingsChanged(db, context.config) ? undefined : context;
}

function inspectInputs(
  db: CodemapDatabase,
  { config }: IndexContext,
  tree: GitTree | undefined,
) {
  const previous = readIndexFingerprint(db);
  const head = tree?.head ?? getCurrentCommit(config.root);
  const { resolverInputs, fingerprint: current } = readIndexInputs(
    config,
    head,
    tree ?? { files: readTrackedManifests(db) },
  );
  const isMoved = isMovedIndex(db, config.root);
  if (previous === undefined || !canUpdate(previous, current, isMoved)) {
    return undefined;
  }
  return { previous, current, resolverInputs, head, isMoved };
}

function inspectChanges(
  db: CodemapDatabase,
  context: IndexContext,
  listedAt: number,
  tree: GitTree | undefined,
  look?: IndexedFilesLook,
  readsChurn = true,
): IndexCheck {
  const { config } = context;
  const inputs = inspectInputs(db, context, tree);
  if (inputs === undefined) return { mode: "full" };
  const { previous, current, resolverInputs, head, isMoved } = inputs;

  const changes = getChangedFiles(db, config, tree, look);
  if (
    changes === null ||
    isNewIndexFaster(db, [...changes.changed, ...changes.deleted])
  ) {
    return { mode: "full" };
  }
  const isBehind =
    isMoved ||
    haveFilesChanged(changes) ||
    haveImportFoldersChanged(changes) ||
    isConfiguredAnew(db, config) ||
    previous.boundaries !== current.boundaries ||
    previous.rules !== current.rules ||
    previous.entryFiles !== current.entryFiles ||
    previous.installed !== current.installed;
  const isChurnBehind = previous.churn !== current.churn;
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

function haveImportFoldersChanged({ importFolders }: ChangedFiles): boolean {
  return importFolders !== undefined && importFolders.changed.size > 0;
}

export type PlanIndexFreshness = "current" | "inputs-only" | "stale";

export function inspectPlanIndex(
  db: CodemapDatabase,
  context: IndexContext = runtimeIndexContext(),
): PlanIndexFreshness {
  try {
    const listedAt = Date.now();
    const usable = readUsableContext(db, context);
    if (usable === undefined) return "stale";
    const tree = hasCommit(db) ? readGitTree(usable.config) : undefined;
    const check = inspectChanges(db, usable, listedAt, tree);
    if (check.mode === undefined) return "current";
    const { snapshot } = check;
    return snapshot === undefined ||
      haveFilesChanged(snapshot.changes) ||
      haveImportFoldersChanged(snapshot.changes)
      ? "stale"
      : "inputs-only";
  } catch {
    return "stale";
  }
}
