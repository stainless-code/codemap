import { existsSync } from "node:fs";
import { resolve } from "node:path";

import { includeNoMatchMessage, isDefaultInclude } from "../config";
import type { ResolvedCodemapConfig } from "../config";
import {
  createSchema,
  deleteMeta,
  dropAll,
  eraseOldIndex,
  getAllFileHashes,
  openDb,
  closeDb,
  EPHEMERAL_NOT_BUILT_MESSAGE,
  getMeta,
  META_CLONES_ENABLED_KEY,
  reconcileBoundaryRules,
  reconcileEntryFileGlobs,
  reconcileRulePacks,
  schemaNeedsRebuild,
  setMeta,
} from "../db";
import type { CodemapDatabase } from "../db";
import { PackageLoadError } from "../lazy-packages";
import { beginJoinedTransaction, endJoinedTransaction } from "../sqlite-db";
import { tidyBaseCache } from "./base-cache";
import { isBundledFile } from "./bundled-files";
import {
  countFileChurn,
  readChurnHistoryAhead,
  refreshFileChurn,
} from "./churn-ingest";
import type { ChurnRefreshMode } from "./churn-ingest";
import { refreshInstalledPackages } from "./declared-packages";
import { listGitFiles, readGitTree } from "./git-tree";
import {
  compareImportFolders,
  lookAtImportFolders,
  persistImportFolders,
  storeImportFolders,
} from "./import-folders";
import type { ImportFolders } from "./import-folders";
import { isFinishedIndex } from "./index-copy";
import {
  hasIndexTables,
  META_COVERAGE_STATE,
  beginPartialCoverage,
  markFullCoverage,
  markPartialCoverage,
} from "./index-coverage";
import {
  collectFiles,
  fetchTableStats,
  getChangedFiles,
  isMovedIndex,
  getCurrentCommit,
  hasOutsideChange,
  indexFiles,
  isIndexableProjectPath,
  META_FILES_LISTED_AT,
  normalizeTargets,
  runtimeIndexContext,
  targetedReindex,
  warnUnreadableFiles,
} from "./index-engine";
import type { IndexContext, TouchedFile } from "./index-engine";
import {
  canUpdate,
  persistIndexFingerprint,
  persistResolverFiles,
  readIndexFingerprint,
  readIndexInputs,
  readTrackedManifests,
} from "./index-fingerprint";
import { inspectIndex, needsFullRebuild } from "./index-inspection";
import type { IndexCheck, IndexSnapshot } from "./index-inspection";
import {
  acquireIndexLock,
  PATIENT_LOCK_WAIT_MS,
  waitForIndexLock,
} from "./index-lock";
import {
  haveClonesSettingsChanged,
  persistClonesSettings,
  persistIndexSettings,
  withIndexSettings,
} from "./index-settings";
import { isNewIndexFaster } from "./new-index-choice";
import { PhaseRecorder, printPerformanceReport } from "./phase-recorder";
import {
  computeResolutionCoverage,
  persistResolutionCoverage,
  readResolutionCoverage,
} from "./resolution-coverage";
import type { ResolutionCoverage } from "./resolution-coverage";
import {
  isServerIndexing,
  refreshIndexInChild,
  serverStopSignal,
} from "./server-indexing";
import type { IndexRefresh, IndexResult, IndexTableStats } from "./types";
import { startFromWorktreeIndexLocked } from "./worktree-index";

function detectToggleChange(
  db: CodemapDatabase,
  key: string,
  label: string,
  wantEnabled: boolean,
  covered: string,
): boolean {
  const lastValue = getMeta(db, key);
  if (lastValue === undefined) {
    setMeta(db, key, wantEnabled ? "1" : "0");
    return false;
  }
  const lastEnabled = lastValue === "1";
  if (lastEnabled === wantEnabled) return false;
  console.error(
    `[${label}] toggle change detected (${lastEnabled} → ${wantEnabled}); upgrading this run to a full rebuild so ${covered}.`,
  );
  return true;
}

function printResolutionCoverage(coverage: ResolutionCoverage): void {
  console.log(`  Resolution coverage`);
  console.log(`  ───────────────────────────────────`);
  console.log(`  ${"resolved:".padEnd(14)}${coverage.resolved}`);
  console.log(`  ${"external:".padEnd(14)}${coverage.external}`);
  console.log(`  ${"not_indexed:".padEnd(14)}${coverage.not_indexed}`);
  console.log(`  ${"unresolved:".padEnd(14)}${coverage.unresolved}`);
  const percent = (coverage.unresolved_ratio * 100).toFixed(1);
  console.log(`  ${percent}% of local imports lack graph edges`);
  printTopSpecifiers("Top unresolved specifiers", coverage.top_unresolved);
  printTopSpecifiers("Top non-indexed specifiers", coverage.top_not_indexed);
  console.log();
}

function databaseBytes(db: CodemapDatabase): number {
  const row = db
    .query<{ bytes: number }>(
      "SELECT page_count * page_size AS bytes FROM pragma_page_count(), pragma_page_size()",
    )
    .get();
  return row?.bytes ?? 0;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[unit]}`;
}

export function formatDuration(ms: number): string {
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

export function formatIndexSummary(input: {
  mode: IndexMode;
  indexed: number;
  deleted?: number;
  totalFiles: number;
  elapsedMs: number;
  databaseBytes: number;
  coverage: Pick<
    ResolutionCoverage,
    "resolved" | "unresolved" | "not_indexed" | "unresolved_ratio"
  >;
}): string {
  const files =
    input.mode === "full"
      ? `${input.totalFiles} ${input.totalFiles === 1 ? "file" : "files"}`
      : `${input.indexed} of ${input.totalFiles} files${input.deleted ? `, removed ${input.deleted}` : ""}`;
  const local =
    input.coverage.resolved +
    input.coverage.unresolved +
    input.coverage.not_indexed;
  const coverage =
    local === 0
      ? "no local imports"
      : `${((1 - input.coverage.unresolved_ratio) * 100).toFixed(1)}% of local imports resolved`;
  return `Indexed ${files} in ${formatDuration(input.elapsedMs)} · ${formatBytes(input.databaseBytes)} database · ${coverage}`;
}

function printTopSpecifiers(
  label: string,
  rows: ResolutionCoverage["top_unresolved"],
): void {
  if (rows.length === 0) return;
  console.log(`  ───────────────────────────────────`);
  console.log(`  ${label}`);
  for (const row of rows) {
    console.log(`    ${row.specifier.padEnd(30)}${row.count}`);
  }
}

/**
 * - `incremental` — git-based diff vs last indexed commit (default).
 * - `full` — re-glob and re-index everything.
 * - `files` — only `options.files` (paths relative to project root).
 */
export type IndexMode = "incremental" | "full" | "files";

export interface RunIndexOptions {
  /**
   * Defaults to `incremental`.
   */
  mode?: IndexMode;
  /**
   * Paths relative to the project root; used only when `mode === "files"`.
   * Normalized to project-relative POSIX form before comparison or storage;
   * non-standard extensions are indexed as text.
   */
  files?: string[];
  /**
   * Suppresses progress logs; parse failures may still be printed. Defaults to `false`.
   */
  quiet?: boolean;
  /**
   * Prints the time and peak memory of each phase. Full rebuilds also include
   * the ten slowest files. Off by default — wired by the CLI's `--performance`
   * flag.
   */
  performance?: boolean;
  /**
   * Explicit sha for `meta.last_indexed_commit` — skips `git rev-parse HEAD`.
   * The base index uses this: its folder has no `.git` so the shell-out
   * would emit `fatal: not a git repository` and stamp an empty string.
   */
  commit?: string;
}

let indexRunChain: Promise<unknown> = Promise.resolve();

/** @internal */
export function runCodemapIndex(
  db: CodemapDatabase,
  options: RunIndexOptions & Pick<IndexCheck, "snapshot">,
  context: IndexContext,
): Promise<IndexResult>;

/**
 * Core indexing pipeline (CLI and `Codemap#index`).
 *
 * @param db - Open database; caller owns the connection lifecycle.
 * @param options - Index mode, optional targeted paths, and logging.
 * @returns Row counts and timing; see {@link IndexResult}.
 *
 * @remarks
 * Serialises in-process and via `<state-dir>/index.lock` for cross-process safety.
 */
export function runCodemapIndex(
  db: CodemapDatabase,
  options?: RunIndexOptions,
): Promise<IndexResult>;

export async function runCodemapIndex(
  db: CodemapDatabase,
  options: RunIndexOptions & Pick<IndexCheck, "snapshot"> = {},
  context?: IndexContext,
): Promise<IndexResult> {
  return enqueueIndexRun(() => {
    const indexContext = context ?? runtimeIndexContext();
    return withIndexLock(indexContext, () =>
      runCodemapIndexLocked(db, options, indexContext),
    );
  });
}

export function indexProject(
  options: RunIndexOptions = {},
): Promise<IndexResult> {
  return enqueueIndexRun(() => {
    const context = runtimeIndexContext();
    return withIndexLock(context, async () => {
      const isUpdate = (options.mode ?? "incremental") === "incremental";
      const db = isUpdate ? openIndexToUpdateLocked(context.config) : openDb();
      try {
        return await runCodemapIndexLocked(db, options, context);
      } finally {
        closeDb(db);
      }
    });
  });
}

function holdsRecordings(db: CodemapDatabase): boolean {
  return (
    hasIndexTables(db) &&
    db
      .query(
        "SELECT 1 FROM query_baselines UNION ALL SELECT 1 FROM coverage LIMIT 1",
      )
      .get() != null
  );
}

function openIndexToUpdateLocked(
  config: ResolvedCodemapConfig,
): CodemapDatabase {
  const db = openDb();
  if (config.ephemeral || isFinishedIndex(db) || holdsRecordings(db)) return db;
  closeDb(db, { readonly: true });
  startFromWorktreeIndexLocked(config);
  return openDb();
}

async function runCodemapIndexLocked(
  db: CodemapDatabase,
  given: RunIndexOptions & Pick<IndexCheck, "snapshot">,
  context: IndexContext,
): Promise<IndexResult> {
  const targeted = given.mode === "files";
  const options = targeted
    ? {
        ...given,
        files: normalizeTargets(context.config.root, given.files ?? []),
      }
    : given;
  const prior = targeted ? targetedPriorCoverage(db) : undefined;
  let includeSetFiles = 0;
  if (targeted && prior !== "full" && !schemaNeedsRebuild(db)) {
    createSchema(db);
    includeSetFiles = collectFiles(context).length;
    if (prior === "none") {
      beginPartialCoverage(db, { anchors: [], includeSetFiles });
    }
  }
  const run = await runCodemapIndexBody(
    db,
    {
      ...options,
      countRows: true,
      partialCoverage:
        prior === undefined || prior === "full"
          ? undefined
          : { anchors: [], files: options.files ?? [], includeSetFiles },
    },
    context,
  );
  return { ...run, stats: run.stats ?? fetchTableStats(db) };
}

type TargetedPriorCoverage = "full" | "partial" | "none";

function targetedPriorCoverage(db: CodemapDatabase): TargetedPriorCoverage {
  const metaTable = db
    .query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'meta'")
    .get();
  if (!metaTable) return "none";
  const stored = getMeta(db, META_COVERAGE_STATE);
  if (stored === "partial") return "partial";
  if (stored === "full") return "full";
  const filesTable = db
    .query(
      "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'files'",
    )
    .get();
  if (!filesTable) return "none";
  const row = db.query<{ n: number }>("SELECT count(*) AS n FROM files").get();
  return (row?.n ?? 0) > 0 ? "full" : "none";
}

function enqueueIndexRun<T>(operation: () => Promise<T>): Promise<T> {
  const run = indexRunChain.then(operation);
  indexRunChain = run.then(
    () => {},
    () => {},
  );
  return run;
}

/**
 * An operation that must also index calls {@link runScopedIndexFilesLocked}
 * rather than an enqueuing entry point: nesting the queue or re-acquiring the
 * lock from the same process deadlocks.
 */
export function runExclusiveIndexOperation<T>(
  operation: () => Promise<T> | T,
): Promise<T> {
  return enqueueIndexRun(async () => {
    const context = runtimeIndexContext();
    const release = await waitForIndexLock(
      context.config.stateDir,
      undefined,
      serverStopSignal(),
    );
    try {
      return await operation();
    } finally {
      release();
    }
  });
}

async function withIndexLock<T>(
  context: IndexContext,
  operation: () => Promise<T>,
): Promise<T> {
  // An in-memory index is private to this process: there is no shared file for
  // another process to corrupt, and taking the lock would create
  // `<state-dir>/index.lock` — exactly what an ephemeral run must not do.
  if (context.config.ephemeral === true) return operation();
  // A server that skipped a batch here would miss those edits for good.
  const release = isServerIndexing()
    ? await waitForIndexLock(
        context.config.stateDir,
        PATIENT_LOCK_WAIT_MS,
        serverStopSignal(),
      )
    : acquireIndexLock(context.config.stateDir);
  try {
    return await operation();
  } finally {
    release();
  }
}

/**
 * Skipped when a table is absent so a mid-rebuild failure keeps the caller's
 * original error rather than a "no such table".
 */
function reconcileConfigDerivedRules(
  db: CodemapDatabase,
  config: IndexContext["config"],
): void {
  const { tables } = db
    .query<{ tables: number }>(
      "SELECT COUNT(*) AS tables FROM sqlite_schema WHERE type = 'table' AND name IN ('boundary_rules', 'banned_import_rules', 'banned_call_rules', 'entry_file_globs')",
    )
    .get()!;
  if (tables < 4) return;
  reconcileBoundaryRules(db, config.boundaries);
  reconcileRulePacks(db, config.rules);
  reconcileEntryFileGlobs(db, config.entryFiles);
}

export function runScopedIndexFiles(options: {
  files: readonly string[];
  anchors: readonly string[];
  includeSetFiles: number;
  quiet?: boolean | undefined;
}): Promise<IndexRefresh> {
  return runExclusiveIndexOperation(() => runScopedIndexFilesLocked(options));
}

export async function runScopedIndexFilesLocked(options: {
  files: readonly string[];
  anchors: readonly string[];
  includeSetFiles: number;
  quiet?: boolean | undefined;
}): Promise<IndexRefresh> {
  const context = runtimeIndexContext();
  const db = openDb();
  try {
    if (schemaNeedsRebuild(db)) {
      removeOldIndex(db, context.config);
      dropAll(db);
    }
    // Before the first row, not after the last: a scoped run that commits part
    // of its plan and then throws would otherwise leave an index whose absent
    // marker reads as complete.
    createSchema(db);
    beginPartialCoverage(db, {
      anchors: options.anchors,
      includeSetFiles: options.includeSetFiles,
    });
    const files = normalizeTargets(context.config.root, options.files);
    return await runCodemapIndexBody(
      db,
      {
        mode: "files",
        files,
        quiet: options.quiet ?? true,
        skipChurn: true,
        partialCoverage: {
          anchors: options.anchors,
          files,
          includeSetFiles: options.includeSetFiles,
        },
      },
      context,
    );
  } finally {
    closeDb(db);
  }
}

export function refreshStaleIndex(): Promise<IndexRefresh | null> {
  if (isServerIndexing()) return enqueueIndexRun(refreshIndexInChild);
  return refreshStaleIndexHere();
}

export function refreshStaleIndexHere(): Promise<IndexRefresh | null> {
  return runCodemapIndexIfNeeded(
    inspectIndex,
    (result) => result,
    PATIENT_LOCK_WAIT_MS,
  );
}

export async function rebuildOutdatedIndex(): Promise<boolean> {
  return runCodemapIndexIfNeeded(
    async (db, context) =>
      (await needsFullRebuild(db, context)) ? { mode: "full" } : {},
    (result) => result !== null,
    PATIENT_LOCK_WAIT_MS,
  );
}

export function runCodemapIndexIfNeeded<T>(
  check: (
    db: CodemapDatabase,
    context: IndexContext,
  ) => IndexCheck | Promise<IndexCheck>,
  read: (result: IndexRefresh | null) => T | Promise<T>,
  lockWaitMs?: number,
): Promise<T> {
  return enqueueIndexRun(async () => {
    const context = runtimeIndexContext();
    if (context.config.ephemeral === true) {
      throw new Error(EPHEMERAL_NOT_BUILT_MESSAGE);
    }
    let result: IndexRefresh | null = null;
    let useChild = isServerIndexing();
    for (;;) {
      const release = await waitForIndexLock(
        context.config.stateDir,
        lockWaitMs,
        serverStopSignal(),
      );
      try {
        const db = useChild
          ? openDb()
          : openIndexToUpdateLocked(context.config);
        let mode: "full" | "incremental" | undefined;
        let hasWritten = false;
        try {
          const checked = isMovedIndex(db, context.config.root)
            ? await inspectIndex(db, context)
            : await check(db, context);
          mode = checked.mode;
          if (mode !== undefined && !(mode === "full" && useChild)) {
            hasWritten = true;
            result = await runCodemapIndexBody(
              db,
              {
                mode,
                quiet: true,
                snapshot: checked.snapshot,
                keepChurn: checked.skipChurn,
              },
              context,
            );
            mode = undefined;
          }
        } finally {
          closeDb(db, { readonly: !hasWritten });
        }
        if (mode === undefined) return await read(result);
      } finally {
        release();
      }
      result = await refreshIndexInChild();
      useChild = false;
    }
  });
}

/**
 * Replace every index table in one transaction, so other connections read the
 * previous complete index until {@link endIndexRebuild}, and an interrupted
 * rebuild leaves it as it was.
 */
function beginIndexRebuild(db: CodemapDatabase, ephemeral?: boolean): void {
  // External: SQLite ignores both of these inside a transaction.
  db.run("PRAGMA synchronous = OFF");
  db.run("PRAGMA foreign_keys = OFF");
  if (ephemeral) db.run("PRAGMA journal_mode = OFF");
  else beginJoinedTransaction(db);
}

/**
 * One transaction for everything an update writes: an update that is killed
 * halfway leaves the previous index. An in-memory index can't roll back,
 * because a rebuild turned its journal off.
 */
function beginIndexUpdate(
  db: CodemapDatabase,
  changedFiles: number,
  ephemeral?: boolean,
): void {
  const cacheMegabytes = Math.max(16, Math.min(changedFiles / 4, 256));
  db.run(`PRAGMA cache_size = ${-1024 * cacheMegabytes}`);
  if (ephemeral !== true) beginJoinedTransaction(db);
}

function endIndexRebuild(
  db: CodemapDatabase,
  outcome: "COMMIT" | "ROLLBACK",
): void {
  endJoinedTransaction(db, outcome);
  db.run("PRAGMA synchronous = NORMAL");
  db.run("PRAGMA foreign_keys = ON");
}

function stampTouchedFiles(
  db: CodemapDatabase,
  touched: readonly TouchedFile[],
): void {
  db.run(
    `UPDATE files SET last_modified = touched.value ->> 'last_modified'
     FROM json_each(?) AS touched WHERE files.path = touched.value ->> 'path'`,
    [JSON.stringify(touched)],
  );
}

type IndexRun = IndexRefresh & { stats?: IndexTableStats };

interface IndexBodyOptions extends RunIndexOptions {
  countRows?: boolean | undefined;
  skipChurn?: boolean | undefined;
  keepChurn?: boolean | undefined;
  snapshot?: IndexSnapshot | undefined;
  partialCoverage?: Parameters<typeof markPartialCoverage>[1] | undefined;
}

async function runCodemapIndexBody(
  db: CodemapDatabase,
  options: IndexBodyOptions,
  context: IndexContext,
): Promise<IndexRun> {
  const phases = options.performance ? new PhaseRecorder() : undefined;
  const reading: { history?: ReturnType<typeof readChurnHistoryAhead> } = {};
  const forgetAnswers = context.resolver.keepAnswers();
  try {
    return await refreshIndexTables(db, options, context, reading, phases);
  } catch (error) {
    try {
      endIndexRebuild(db, "ROLLBACK");
    } catch {
      // SQLite already rolled back, for example because the disk is full.
    }
    if (error instanceof PackageLoadError) {
      throw new PackageLoadError(
        `The index was not updated. ${error.message}`,
        { cause: error },
      );
    }
    throw error;
  } finally {
    forgetAnswers();
    reading.history?.cancel();
    phases?.stop();
  }
}

function removeOldIndex(
  db: CodemapDatabase,
  { stateDir }: { stateDir: string },
): void {
  eraseOldIndex(db);
  tidyBaseCache(stateDir);
}

function listGitFilesOrLeaveErrorToCollect(
  config: ResolvedCodemapConfig,
): ReturnType<typeof listGitFiles> | undefined {
  try {
    return listGitFiles(config);
  } catch {
    return undefined;
  }
}

function collectForRebuild(
  context: IndexContext,
  quiet: boolean,
  gitFiles?: ReadonlySet<string> | null,
): string[] {
  const bundled: string[] = [];
  const files = collectFiles({ ...context, bundled, gitFiles });
  if (
    !quiet &&
    files.length === 0 &&
    bundled.length === 0 &&
    !isDefaultInclude(context.config.include)
  ) {
    console.error(includeNoMatchMessage(context.config.include));
  }
  if (!quiet && bundled.length > 0) {
    console.log(
      `  Left out ${bundled.length} bundled or minified files. To index them, set skipBundledFiles to false.`,
    );
  }
  return files;
}

async function refreshIndexTables(
  db: CodemapDatabase,
  options: IndexBodyOptions,
  given: IndexContext,
  reading: { history?: ReturnType<typeof readChurnHistoryAhead> },
  phases?: PhaseRecorder,
): Promise<IndexRun> {
  const quiet = options.quiet ?? false;
  const startedAt = performance.now();
  const { snapshot } = options;
  const listedAt = snapshot?.listedAt ?? Date.now();
  let mode: IndexMode = options.mode ?? "incremental";

  const needsSchemaRebuild = schemaNeedsRebuild(db);
  const context = withIndexSettings(db, given);
  const { config, isExtractedCommit } = context;
  let tree = snapshot?.tree;
  if (
    snapshot === undefined &&
    mode === "incremental" &&
    !needsSchemaRebuild &&
    !isExtractedCommit
  ) {
    tree = readGitTree(config);
  }
  const commit = options.commit ?? tree?.head ?? getCurrentCommit(config.root);
  const head = isExtractedCommit ? "" : commit;
  const isFull = mode === "full" || needsSchemaRebuild;
  if (!isFull) createSchema(db);
  const isMoved = !isFull && isMovedIndex(db, config.root);
  let gitFiles: ReturnType<typeof listGitFilesOrLeaveErrorToCollect>;
  if (isFull && !tree && !isExtractedCommit) {
    phases?.enter("collect");
    gitFiles = listGitFilesOrLeaveErrorToCollect(config);
    phases?.enter("other");
  }
  // The resolver and the persisted fingerprint must describe the same inputs,
  // in that order: snapshot first, then let the shared resolver rebuild its
  // factories from that snapshot.
  const { resolverInputs, fingerprint } =
    snapshot ??
    readIndexInputs(
      config,
      head,
      tree ?? { files: isFull ? (gitFiles ?? []) : readTrackedManifests(db) },
    );
  context.resolver.syncResolverInputs(resolverInputs.fingerprint);
  let previous: ReturnType<typeof readIndexFingerprint>;
  if (needsSchemaRebuild) {
    mode = "full";
    if (!quiet) console.error("  Index schema changed, rebuilding...");
    removeOldIndex(db, config);
  } else if (mode !== "full") {
    previous = readIndexFingerprint(db);
    if (
      detectToggleChange(
        db,
        META_CLONES_ENABLED_KEY,
        "clones",
        config.clones.enabled,
        "clone_token_streams covers every file",
      )
    )
      mode = "full";
    // Only whole-tree incremental runs: a scoped (`files`) run declares partial
    // coverage and re-derives the clone pass anyway, so it must not promote.
    if (mode === "incremental" && haveClonesSettingsChanged(db, config)) {
      console.error(
        `[clones] settings change detected; upgrading this run to a full rebuild so clone groups are recomputed.`,
      );
      mode = "full";
    }
    if (
      previous === undefined
        ? mode === "incremental" &&
          getMeta(db, "last_indexed_commit") !== undefined
        : !canUpdate(previous, fingerprint, isMoved) ||
          (isMoved && mode === "files")
    ) {
      mode = "full";
    }
  }

  let result: Omit<IndexRefresh, "resolution_coverage">;
  let churnMode: ChurnRefreshMode = "full";
  let churnChangedPaths: string[] | undefined;
  let deletedCount = 0;
  let importsChanged = true;
  let resolvedFiles: string[] = [];
  let removedFiles: string[] = [];
  let counted: IndexTableStats | undefined;
  let importFolders: ImportFolders | undefined;
  const hasInstalled = () =>
    previous !== undefined && previous.installed !== fingerprint.installed;
  const startRebuild = () => {
    if (head !== "" && config.churn.file === null) {
      reading.history = readChurnHistoryAhead({
        projectRoot: config.root,
        head,
        since: config.churn.since,
        lines: config.churn.lines,
      });
    }
    beginIndexRebuild(db, config.ephemeral);
  };
  try {
    if (mode === "full") {
      churnMode = "full";
      if (!quiet) console.log("  Full rebuild requested...");
      phases?.enter("collect");
      const files = collectForRebuild(context, quiet, gitFiles);
      if (options.mode === "files") {
        const discovered = new Set(files);
        for (const path of options.files ?? []) {
          if (
            discovered.has(path) ||
            !existsSync(resolve(config.root, path)) ||
            !isIndexableProjectPath(config.root, path) ||
            isBundledFile(config, path)
          ) {
            continue;
          }
          discovered.add(path);
          files.push(path);
        }
      }
      phases?.enter("other");
      startRebuild();
      const run = await indexFiles(
        db,
        files,
        true,
        undefined,
        {
          quiet,
          phases,
          commit,
        },
        context,
      );
      ({ resolvedFiles } = run);
      result = {
        mode: "full",
        indexed: run.indexed,
        skipped: run.skipped,
        elapsedMs: run.elapsedMs,
      };
    } else if (mode === "files") {
      const targetFiles = options.files ?? [];
      const indexed = new Set([
        ...getAllFileHashes(db).keys(),
        ...targetFiles.filter(
          (path) =>
            isIndexableProjectPath(config.root, path) &&
            !isBundledFile(config, path),
        ),
      ]);
      importFolders = compareImportFolders(
        config.root,
        lookAtImportFolders(db, config.root),
        (path) => indexed.has(path),
      );
      const outside = {
        folders: importFolders,
        hasInstalled: hasInstalled(),
      };
      beginIndexUpdate(db, targetFiles.length, config.ephemeral);
      if (targetFiles.length === 0 && !hasOutsideChange(outside)) {
        churnMode = "idle";
        churnChangedPaths = [];
        importsChanged = false;
        result = {
          mode: "files",
          indexed: 0,
          skipped: 0,
          elapsedMs: 0,
          idle: true,
        };
      } else {
        churnMode = "incremental";
        churnChangedPaths = targetFiles;
        const run = await targetedReindex(
          db,
          targetFiles,
          quiet,
          context,
          phases,
          outside,
        );
        ({ importsChanged, resolvedFiles, removedFiles, stats: counted } = run);
        result = {
          mode: "files",
          indexed: run.indexed,
          skipped: run.skipped,
          elapsedMs: run.elapsedMs,
        };
      }
    } else {
      const diff =
        snapshot?.changes ??
        getChangedFiles(db, config, tree, undefined, isExtractedCommit);
      if (diff && !isNewIndexFaster(db, [...diff.changed, ...diff.deleted])) {
        beginIndexUpdate(
          db,
          diff.changed.length + diff.deleted.length,
          config.ephemeral,
        );
        warnUnreadableFiles(diff.unreadable ?? []);
        if (!quiet) {
          console.log(
            `  Incremental: ${diff.changed.length} changed, ${diff.deleted.length} deleted`,
          );
        }
        ({ importFolders } = diff);
        const outside = {
          folders: importFolders,
          hasInstalled: hasInstalled(),
        };
        if (
          isMoved ||
          diff.changed.length > 0 ||
          diff.deleted.length > 0 ||
          hasOutsideChange(outside)
        ) {
          churnMode = diff.changed.length === 0 ? "deletions" : "incremental";
          churnChangedPaths = diff.changed;
          deletedCount = diff.deleted.length;
          const indexedPaths = diff.existingPaths;
          for (const f of diff.changed) indexedPaths.add(f);
          const run = await indexFiles(
            db,
            diff.changed,
            false,
            indexedPaths,
            {
              quiet,
              sourceCache: diff.sourceCache,
              existingHashes: diff.existingHashes,
              phases,
              deletedPaths: diff.deleted,
              outside,
              commit,
            },
            context,
          );
          ({
            importsChanged,
            resolvedFiles,
            removedFiles,
            stats: counted,
          } = run);
          stampTouchedFiles(db, diff.touched ?? []);
          result = {
            mode: "incremental",
            indexed: run.indexed,
            skipped: run.skipped,
            elapsedMs: run.elapsedMs,
            ...(diff.changed.length === 0 ? { idle: true } : {}),
          };
        } else {
          churnMode = "idle";
          churnChangedPaths = [];
          importsChanged = false;
          if (!quiet) console.log("  Index is up to date");
          result = {
            mode: "incremental",
            indexed: 0,
            skipped: 0,
            elapsedMs: 0,
            idle: true,
          };
        }
      } else {
        churnMode = "full";
        if (!quiet) {
          console.log(
            diff
              ? `  ${diff.changed.length + diff.deleted.length} files changed, a full rebuild is faster...`
              : "  No previous index or unknown last commit, doing full rebuild...",
          );
        }
        phases?.enter("collect");
        const files = collectForRebuild(context, quiet);
        phases?.enter("other");
        startRebuild();
        const run = await indexFiles(
          db,
          files,
          true,
          undefined,
          {
            quiet,
            phases,
            commit,
          },
          context,
        );
        ({ resolvedFiles } = run);
        result = {
          mode: "full",
          indexed: run.indexed,
          skipped: run.skipped,
          elapsedMs: run.elapsedMs,
        };
      }
    }
  } catch (error) {
    try {
      reconcileConfigDerivedRules(db, config);
    } catch (reconcileError) {
      console.error(
        `[rules] reconcile failed after the run errored: ${reconcileError instanceof Error ? reconcileError.message : String(reconcileError)}`,
      );
    }
    throw error;
  }
  reconcileConfigDerivedRules(db, config);
  if (result.mode !== "full" && hasInstalled()) {
    refreshInstalledPackages(db, config.root);
  }

  const churnChanged = previous?.churn !== fingerprint.churn;
  let churn = fingerprint.churn;
  if (options.skipChurn === true && result.mode !== "full") {
    churn = "";
  } else if (options.keepChurn === true && churnMode === "idle" && previous) {
    // The rows are right for the commit they were made for. A later run that
    // needs them sees that commit and adds the ones after it.
    churn = previous.churn;
  } else if (churnMode !== "idle" || churnChanged || previous === undefined) {
    phases?.enter("churn");
    const refresh = refreshFileChurn(db, {
      quiet,
      mode: churnChanged ? "full" : churnMode,
      // An earlier run left churn out, for files that this one doesn't know.
      changedPaths: previous?.churn ? churnChangedPaths : undefined,
      commit: head,
      projectRoot: config.root,
      halfLifeDays: config.churn.halfLifeDays,
      since: config.churn.since,
      lines: config.churn.lines,
      churnFile: config.churn.file,
      history: await reading.history?.result,
    });
    const isCurrent = refresh.ok || (head === "" && config.churn.file === null);
    if (!isCurrent) churn = "";
  }
  phases?.enter("stats");
  // With the same imports the stored coverage still holds: another manifest or
  // tsconfig makes a full run. An explicit run without a changed file looks for
  // installed packages too.
  const hasSameImports =
    !importsChanged &&
    !isMoved &&
    (churnMode !== "idle" || snapshot !== undefined);
  const resolutionCoverage = hasSameImports
    ? readResolutionCoverage(db, config)
    : computeResolutionCoverage(db, config);
  persistResolutionCoverage(db, resolutionCoverage);
  const stats = options.countRows
    ? counted
      ? { ...counted, file_churn: countFileChurn(db) }
      : fetchTableStats(db)
    : undefined;
  phases?.enter("other");
  const isUpdatedLater = !isExtractedCommit;
  db.transaction(() => {
    // A targeted run cannot certify discovery or extraction of legacy rows.
    if (result.mode === "incremental")
      setMeta(db, "last_indexed_commit", commit);
    if (result.mode !== "files")
      setMeta(db, META_FILES_LISTED_AT, String(listedAt));
    if (isUpdatedLater && importsChanged) {
      const known = importFolders?.known ?? new Map();
      persistImportFolders(db, config.root, context.resolver, known, {
        resolvedFiles,
        removedFiles,
        readAt: listedAt,
      });
    } else if (isUpdatedLater && importFolders?.isStale) {
      storeImportFolders(db, importFolders.known);
    }
    // Every run that wrote rows records what it extracted from, a scoped
    // (`files`) run included: without it a later run cannot see that the
    // resolver inputs moved, and hash-based skipping keeps the stale edges.
    if (
      result.mode === "full" ||
      result.mode === "files" ||
      previous !== undefined
    ) {
      persistIndexFingerprint(db, { ...fingerprint, churn });
      persistResolverFiles(db, resolverInputs);
    }
    persistIndexSettings(db, config);
    persistClonesSettings(db, config, result.mode === "full");
    if (result.mode === "full") {
      markFullCoverage(db);
    } else if (options.partialCoverage !== undefined) {
      markPartialCoverage(db, options.partialCoverage);
      // A scoped index is not complete at HEAD: without the stamp, a run that
      // reads the whole index rebuilds it first.
      deleteMeta(db, "last_indexed_commit");
    }
  })();
  phases?.enter("commit");
  if (result.mode === "full") endIndexRebuild(db, "COMMIT");
  else endJoinedTransaction(db, "COMMIT");
  const performanceReport = phases?.finish(result.elapsedMs);
  if (!quiet && result.idle !== true) {
    printResolutionCoverage(resolutionCoverage);
  }
  // Deletion-only runs are idle for churn but still changed the index.
  if (!quiet && stats && (result.idle !== true || deletedCount > 0)) {
    if (performanceReport) printPerformanceReport(performanceReport);
    console.log(
      `  ${formatIndexSummary({
        mode: result.mode,
        indexed: result.indexed,
        deleted: deletedCount,
        totalFiles: stats.files,
        elapsedMs: performance.now() - startedAt,
        databaseBytes: databaseBytes(db),
        coverage: resolutionCoverage,
      })}`,
    );
  }
  return {
    ...result,
    ...(stats && { stats }),
    resolution_coverage: resolutionCoverage,
  };
}
