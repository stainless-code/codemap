import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  createSchema,
  deleteMeta,
  openDb,
  closeDb,
  EPHEMERAL_NOT_BUILT_MESSAGE,
  getMeta,
  META_CLONES_ENABLED_KEY,
  META_FTS5_ENABLED_KEY,
  reconcileBoundaryRules,
  reconcileRulePacks,
  schemaNeedsRebuild,
  setMeta,
} from "../db";
import type { CodemapDatabase } from "../db";
import { CLONE_TOKEN_VERSION } from "../extractors/clone-tokens";
import { beginJoinedTransaction, endJoinedTransaction } from "../sqlite-db";

/** `meta` key recording the clone settings the derived pass was built with. */
const META_CLONES_SETTINGS_KEY = "clones_settings";
import { refreshFileChurn } from "./churn-ingest";
import type { ChurnRefreshMode } from "./churn-ingest";
import { readGitTree } from "./git-tree";
import {
  META_COVERAGE_STATE,
  beginPartialCoverage,
  markFullCoverage,
  markPartialCoverage,
} from "./index-coverage";
import {
  collectFiles,
  fetchTableStats,
  getChangedFiles,
  getCurrentCommit,
  indexFiles,
  isIndexableProjectPath,
  normalizeProjectPath,
  runtimeIndexContext,
  targetedReindex,
  warnUnreadableFiles,
} from "./index-engine";
import type { IndexContext } from "./index-engine";
import {
  computeIndexFingerprint,
  computeResolverInputFingerprint,
  invalidateIndexFingerprint,
  persistIndexFingerprint,
  readIndexFingerprint,
} from "./index-fingerprint";
import { inspectIndex, needsFullRebuild } from "./index-inspection";
import {
  acquireIndexLock,
  PATIENT_LOCK_WAIT_MS,
  waitForIndexLock,
} from "./index-lock";
import {
  computeResolutionCoverage,
  persistResolutionCoverage,
} from "./resolution-coverage";
import type { ResolutionCoverage } from "./resolution-coverage";
import {
  isServerIndexing,
  refreshIndexInChild,
  serverStopSignal,
} from "./server-indexing";
import type {
  IndexPerformanceReport,
  IndexResult,
  IndexTableStats,
} from "./types";

/**
 * Returns `true` when the persisted `meta.fts5_enabled` differs from the
 * current resolved config and the caller should upgrade an incremental
 * run to a full rebuild (`docs/plans/fts5-mermaid.md` Q3). First-run
 * (`undefined` meta) seeds the value silently.
 */
function detectFts5ToggleChange(
  db: CodemapDatabase,
  wantEnabled: boolean,
): boolean {
  const lastValue = getMeta(db, META_FTS5_ENABLED_KEY);
  if (lastValue === undefined) {
    setMeta(db, META_FTS5_ENABLED_KEY, wantEnabled ? "1" : "0");
    return false;
  }
  const lastEnabled = lastValue === "1";
  if (lastEnabled === wantEnabled) return false;
  console.error(
    `[fts5] toggle change detected (${lastEnabled} → ${wantEnabled}); upgrading this run to a full rebuild so source_fts is consistently populated.`,
  );
  return true;
}

/**
 * Clone detection has the same toggle semantics as FTS5: the derived pass can
 * only be correct when every file has a cached token stream, and only a full
 * rebuild tokenises every file. First run (`undefined` meta) seeds silently.
 */
function detectClonesToggleChange(
  db: CodemapDatabase,
  wantEnabled: boolean,
): boolean {
  const lastValue = getMeta(db, META_CLONES_ENABLED_KEY);
  if (lastValue === undefined) {
    setMeta(db, META_CLONES_ENABLED_KEY, wantEnabled ? "1" : "0");
    return false;
  }
  const lastEnabled = lastValue === "1";
  if (lastEnabled === wantEnabled) return false;
  console.error(
    `[clones] toggle change detected (${lastEnabled} → ${wantEnabled}); upgrading this run to a full rebuild so clone_token_streams covers every file.`,
  );
  return true;
}

/**
 * `meta` value for {@link META_CLONES_SETTINGS_KEY}: the clone settings the
 * cached stream table + derived groups were built with — `[enabled, minTokens,
 * mode, tokenVersion]`. The version is part of the value so a stream-format
 * change forces a rebuild and old and new streams never mix (#420). Kept in
 * `run-index` (not `db.ts`) to stay within the clone-toggle scope; a later
 * cleanup may move it next to `META_CLONES_ENABLED_KEY`.
 */
function clonesSettingsValue(config: IndexContext["config"]): string {
  return JSON.stringify([
    config.clones.enabled,
    config.clones.minTokens,
    config.clones.mode,
    CLONE_TOKEN_VERSION,
  ]);
}

/**
 * Clone settings that change results (`enabled`, `minTokens`, `mode`) must
 * invalidate the derived pass: an `minTokens` edit leaves the extraction
 * fingerprint untouched, so an unchanged tree would go idle and keep stale
 * groups. A missing settings record means the index predates it (legacy or
 * first run) — with clones enabled the stream cache may be partial, so force
 * a full rebuild instead of seeding silently.
 *
 * Scoped (`files`) runs are deliberately out of scope: they claim partial
 * coverage by construction and re-derive the clone pass over the cached
 * streams, so promoting them would defeat scoping (the call site gates on
 * `mode === "incremental"`).
 */
function detectClonesSettingsChange(
  db: CodemapDatabase,
  config: IndexContext["config"],
): boolean {
  const want = clonesSettingsValue(config);
  const last = getMeta(db, META_CLONES_SETTINGS_KEY);
  if (last === undefined) return config.clones.enabled;
  if (last === want) return false;
  console.error(
    `[clones] settings change detected; upgrading this run to a full rebuild so clone groups are recomputed.`,
  );
  return true;
}

function emptyStats(): IndexTableStats {
  return {
    files: 0,
    symbols: 0,
    imports: 0,
    exports: 0,
    components: 0,
    dependencies: 0,
    markers: 0,
    type_members: 0,
    type_heritage: 0,
    calls: 0,
    css_vars: 0,
    css_classes: 0,
    css_keyframes: 0,
    scopes: 0,
    references: 0,
    bindings: 0,
    import_specifiers: 0,
    function_params: 0,
    runtime_markers: 0,
    test_suites: 0,
    re_export_chains: 0,
    module_cycles: 0,
    dynamic_imports: 0,
    file_metrics: 0,
    file_churn: 0,
  };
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

/** Bytes in the main database file (pages × page size; excludes the WAL). */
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

/**
 * One-line outcome printed last by every non-idle index run (#296):
 * `Indexed 50 files in 412ms · 1.4 MB database · 96.3% of local imports resolved`.
 */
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

const NOTHING_INDEXED: Omit<IndexPerformanceReport, "churn_ms"> = {
  collect_ms: 0,
  parse_ms: 0,
  insert_ms: 0,
  index_create_ms: 0,
  bindings_ms: 0,
  module_cycles_ms: 0,
  re_export_chains_ms: 0,
  heritage_ms: 0,
  clones_ms: 0,
  total_ms: 0,
  slowest_files: [],
};

function patchPerformanceJsonWithChurn(
  churnMs: number,
  replaceWith?: Omit<IndexPerformanceReport, "churn_ms">,
): void {
  const perfJsonPath = process.env.CODEMAP_PERFORMANCE_JSON;
  if (perfJsonPath === undefined || perfJsonPath === "") return;
  try {
    if (replaceWith === undefined && !existsSync(perfJsonPath)) {
      writeFileSync(
        perfJsonPath,
        JSON.stringify({ churn_ms: churnMs } satisfies Pick<
          IndexPerformanceReport,
          "churn_ms"
        >),
      );
      return;
    }
    const perf =
      replaceWith ??
      (JSON.parse(
        readFileSync(perfJsonPath, "utf-8"),
      ) as IndexPerformanceReport);
    writeFileSync(
      perfJsonPath,
      JSON.stringify({ ...perf, churn_ms: churnMs }, null, 2),
    );
  } catch (err) {
    console.error(
      `[churn] failed to patch performance JSON: ${err instanceof Error ? err.message : err}`,
    );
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
   * Emits a per-phase timing breakdown. Full rebuilds also include the ten
   * slowest files. Off by default — wired by the CLI's `--performance` flag.
   */
  performance?: boolean;
  /**
   * Explicit sha for `meta.last_indexed_commit` — skips `git rev-parse HEAD`.
   * Audit-cache reindex uses this: the cache dir has no `.git` so the shell-out
   * would emit `fatal: not a git repository` and stamp an empty string.
   */
  commit?: string;
  /**
   * `--discard-legacy-churn`: on the first rebuild of a pre-#380 index whose
   * churn rows the refresh cannot rewrite, drop them instead of keeping them.
   * See `adoptLegacyIngestedChurn`.
   */
  discardLegacyChurn?: boolean;
}

let indexRunChain: Promise<unknown> = Promise.resolve();

/** @internal Run against an explicit project context, such as a Git archive. */
export function runCodemapIndex(
  db: CodemapDatabase,
  options: RunIndexOptions,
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
  options: RunIndexOptions = {},
  context?: IndexContext,
): Promise<IndexResult> {
  return enqueueIndexRun(async () => {
    const indexContext = context ?? runtimeIndexContext();
    const normalizedOptions =
      options.mode === "files"
        ? {
            ...options,
            files: [
              ...new Set(
                (options.files ?? [])
                  .map(normalizeProjectPath)
                  .filter((path): path is string => path !== null),
              ),
            ],
          }
        : options;
    return withIndexLock(indexContext, async () => {
      const targeted = normalizedOptions.mode === "files";
      const prior = targeted ? targetedPriorCoverage(db) : undefined;
      let includeSetFiles = 0;
      if (targeted && prior !== "full" && !schemaNeedsRebuild(db)) {
        createSchema(db);
        includeSetFiles = collectFiles(indexContext).length;
        if (prior === "none") {
          beginPartialCoverage(db, { anchors: [], includeSetFiles });
        }
      }
      const result = await runCodemapIndexBody(
        db,
        normalizedOptions,
        indexContext,
      );
      if (
        targeted &&
        prior !== undefined &&
        prior !== "full" &&
        result.mode === "files"
      ) {
        markPartialCoverage(db, {
          anchors: [],
          files: normalizedOptions.files ?? [],
          includeSetFiles,
        });
        deleteMeta(db, "last_indexed_commit");
      }
      return result;
    });
  });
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
 * Run `operation` in this process's index queue slot and under the
 * cross-process `<state-dir>/index.lock`, so nothing can rebuild the index
 * between a write and the read that follows it.
 *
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
 * Reconcile the config-derived rule tables (`boundary_rules`,
 * `banned_import_rules` / `banned_call_rules`). Skipped when a table is absent
 * so a mid-rebuild failure keeps the caller's original error rather than a
 * "no such table".
 */
function reconcileConfigDerivedRules(
  db: CodemapDatabase,
  config: IndexContext["config"],
): void {
  const boundaryRulesTable = db
    .query(
      "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'boundary_rules'",
    )
    .get();
  if (boundaryRulesTable) reconcileBoundaryRules(db, config.boundaries);
  const rulePackTables = db
    .query<{ n: number }>(
      "SELECT count(*) AS n FROM sqlite_schema WHERE type = 'table' AND name IN ('banned_import_rules', 'banned_call_rules')",
    )
    .get();
  if (rulePackTables?.n === 2) reconcileRulePacks(db, config.rules);
}

/**
 * Index exactly `files` as one increment of the persistent index, then record
 * that the index is now partial (scoped) coverage.
 *
 * Shares the in-process queue and the cross-process index lock with every other
 * run. A scoped run never stamps `last_indexed_commit`: the index is known to
 * be behind the tree, and leaving the stamp absent is what makes a whole-repo
 * recipe rebuild before answering.
 */
export function runScopedIndexFiles(options: {
  files: readonly string[];
  anchors: readonly string[];
  includeSetFiles: number;
  quiet?: boolean | undefined;
}): Promise<IndexResult> {
  return runExclusiveIndexOperation(() => runScopedIndexFilesLocked(options));
}

/**
 * {@link runScopedIndexFiles} for a caller that already holds the queue slot
 * and the index lock — the scoped path reads its result under the same
 * serialization, so it cannot release and re-acquire in between.
 */
export async function runScopedIndexFilesLocked(options: {
  files: readonly string[];
  anchors: readonly string[];
  includeSetFiles: number;
  quiet?: boolean | undefined;
}): Promise<IndexResult> {
  const context = runtimeIndexContext();
  const db = openDb();
  try {
    // Before the first row, not after the last: a scoped run that commits part
    // of its plan and then throws would otherwise leave an index whose absent
    // marker reads as complete. Claiming nothing yet is the honest state, and a
    // promoted run clears it through `markFullCoverage`. The schema comes
    // first because a scoped run is exactly the one that can start from an
    // empty file — the marker needs a `meta` table to live in.
    createSchema(db);
    beginPartialCoverage(db, {
      anchors: options.anchors,
      includeSetFiles: options.includeSetFiles,
    });
    const files = [
      ...new Set(
        options.files
          .map(normalizeProjectPath)
          .filter((path): path is string => path !== null),
      ),
    ];
    const result = await runCodemapIndexBody(
      db,
      {
        mode: "files",
        files,
        quiet: options.quiet ?? true,
        skipChurn: true,
      },
      context,
    );
    // The body promotes a `mode: "files"` run to a full rebuild when the schema
    // changed, the fts5 toggle flipped, or the extraction fingerprint moved. It
    // has already marked full coverage and stamped the commit inside that run;
    // partial bookkeeping here would relabel a complete index `partial` with
    // `indexed_files == include_set_files`, and dropping the stamp would force
    // a whole-tree rebuild on every later whole-repo run.
    if (result.mode === "full") return result;
    markPartialCoverage(db, {
      anchors: options.anchors,
      // What the run actually wrote, not what it was asked to write: an
      // unreadable file — or one whose parse failed — has no `files` row, so
      // claiming it would let a later run answer from nothing.
      files,
      includeSetFiles: options.includeSetFiles,
    });
    // A targeted write stamps `last_indexed_commit` with HEAD, which would
    // make the scoped index look complete-at-HEAD. Drop the stamp: the marker,
    // not the commit, is what says how much is indexed, and an absent stamp is
    // what makes a whole-repo run rebuild first.
    deleteMeta(db, "last_indexed_commit");
    return result;
  } finally {
    closeDb(db);
  }
}

/** Bring the index up to date, or do nothing when it already is. */
export function refreshStaleIndex(): Promise<IndexResult | null> {
  // The check and an incremental run are synchronous and would block requests.
  if (isServerIndexing()) return enqueueIndexRun(refreshIndexInChild);
  return runCodemapIndexIfNeeded(
    (db, context) => {
      const mode = inspectIndex(db, context);
      if (mode === "full") return mode;
      return detectClonesSettingsChange(db, context.config) ? "full" : mode;
    },
    (result) => result,
    PATIENT_LOCK_WAIT_MS,
  );
}

/** Rebuild an index that a targeted run could only promote to a full one. */
export async function rebuildOutdatedIndex(): Promise<boolean> {
  return runCodemapIndexIfNeeded(
    (db, context) =>
      needsFullRebuild(db, context) ||
      detectClonesSettingsChange(db, context.config)
        ? "full"
        : undefined,
    (result) => result !== null,
    PATIENT_LOCK_WAIT_MS,
  );
}

/**
 * Inspect, refresh and read while holding the same queue slot and process lock.
 * A server hands a full rebuild to a child process, which takes the lock itself,
 * and then inspects again.
 */
export function runCodemapIndexIfNeeded<T>(
  selectMode: (
    db: CodemapDatabase,
    context: IndexContext,
  ) => "full" | "incremental" | undefined,
  read: (result: IndexResult | null) => T | Promise<T>,
  lockWaitMs?: number,
): Promise<T> {
  return enqueueIndexRun(async () => {
    const context = runtimeIndexContext();
    if (context.config.ephemeral === true) {
      // No caller reaches this: `readPreparedQuery` returns before this seam for
      // `:memory:` (there is no persistent index to inspect or refresh), and the
      // in-memory build belongs to the ephemeral queue
      // (`src/application/ephemeral.ts`), which owns the handle. Fail loudly
      // instead of reading or indexing a database this seam does not own.
      throw new Error(EPHEMERAL_NOT_BUILT_MESSAGE);
    }
    let result: IndexResult | null = null;
    let useChild = isServerIndexing();
    for (;;) {
      const release = await waitForIndexLock(
        context.config.stateDir,
        lockWaitMs,
        serverStopSignal(),
      );
      try {
        const db = openDb();
        let mode: "full" | "incremental" | undefined;
        try {
          mode = selectMode(db, context);
          // The run itself would turn into a full rebuild, in this process.
          if (
            useChild &&
            mode === "incremental" &&
            detectClonesSettingsChange(db, context.config)
          ) {
            mode = "full";
          }
          if (mode !== undefined && !(mode === "full" && useChild)) {
            result = await runCodemapIndexBody(
              db,
              { mode, quiet: true },
              context,
            );
            mode = undefined;
          }
        } finally {
          closeDb(db);
        }
        // Awaited so an async reader keeps the queue slot and lock until it finishes.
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
 *
 * The in-memory index has no other connection and no journal to roll back.
 */
function beginIndexRebuild(db: CodemapDatabase, ephemeral?: boolean): void {
  // SQLite ignores both of these inside a transaction.
  db.run("PRAGMA synchronous = OFF");
  db.run("PRAGMA foreign_keys = OFF");
  if (ephemeral) db.run("PRAGMA journal_mode = OFF");
  else beginJoinedTransaction(db);
}

/** Publish the rebuilt index to every reader, or go back to the previous one. */
function endIndexRebuild(
  db: CodemapDatabase,
  outcome: "COMMIT" | "ROLLBACK",
): void {
  endJoinedTransaction(db, outcome);
  db.run("PRAGMA synchronous = NORMAL");
  db.run("PRAGMA foreign_keys = ON");
}

interface IndexBodyOptions extends RunIndexOptions {
  /** Do not walk the Git history, unless the run becomes a full one. */
  skipChurn?: boolean | undefined;
}

async function runCodemapIndexBody(
  db: CodemapDatabase,
  options: IndexBodyOptions,
  context: IndexContext,
): Promise<IndexResult> {
  try {
    return await refreshIndexTables(db, options, context);
  } catch (error) {
    try {
      endIndexRebuild(db, "ROLLBACK");
    } catch {
      // SQLite already rolled back, for example because the disk is full.
    }
    throw error;
  }
}

async function refreshIndexTables(
  db: CodemapDatabase,
  options: IndexBodyOptions,
  context: IndexContext,
): Promise<IndexResult> {
  const { config } = context;
  const quiet = options.quiet ?? false;
  const startedAt = performance.now();
  let mode: IndexMode = options.mode ?? "incremental";

  const wantPerformance = options.performance === true;

  const needsSchemaRebuild = schemaNeedsRebuild(db);
  const tree =
    mode === "incremental" && !needsSchemaRebuild && !context.fromArchive
      ? readGitTree(config)
      : undefined;
  const commit = options.commit ?? tree?.head ?? getCurrentCommit(config.root);
  const head = context.fromArchive ? "" : commit;
  // The resolver and the persisted fingerprint must describe the same inputs,
  // in that order: snapshot first, then let the shared resolver rebuild its
  // factories from that snapshot. An edit made while this run parses then
  // leaves the old snapshot behind — stale on the next check — instead of
  // certifying resolution that used the new config as fresh.
  const resolverInputs = computeResolverInputFingerprint(config, tree);
  const fingerprint = computeIndexFingerprint(config, head, resolverInputs);
  context.resolver.syncResolverInputs(resolverInputs);
  let previous: ReturnType<typeof readIndexFingerprint>;
  if (needsSchemaRebuild) {
    mode = "full";
    if (!quiet) console.error("  Index schema changed, rebuilding...");
  } else if (mode !== "full") {
    // These metadata keys may not exist on a fresh database.
    createSchema(db);
    previous = readIndexFingerprint(db);
    if (detectFts5ToggleChange(db, config.fts5)) mode = "full";
    if (detectClonesToggleChange(db, config.clones.enabled)) mode = "full";
    // Only whole-tree incremental runs: a scoped (`files`) run declares partial
    // coverage and re-derives the clone pass anyway, so it must not promote.
    if (mode === "incremental" && detectClonesSettingsChange(db, config))
      mode = "full";
    if (
      previous === undefined
        ? mode === "incremental" &&
          getMeta(db, "last_indexed_commit") !== undefined
        : previous.extraction !== fingerprint.extraction
    ) {
      mode = "full";
    }
    // Incremental and targeted writes may commit before derived tables finish.
    // Publish the fingerprint again only after a complete run.
    if (previous !== undefined) invalidateIndexFingerprint(db);
  }

  // Boundary rules and rule packs track the resolved config exactly. The
  // reconciler runs in `finally` because a full rebuild calls `dropAll` inside
  // `indexFiles`, which wipes both (config-derived); reconciling AFTER the index
  // pipeline returns survives that drop on every code path.
  let result: Omit<IndexResult, "resolution_coverage">;
  let churnMode: ChurnRefreshMode = "full";
  let churnChangedPaths: string[] | undefined;
  let deletedCount = 0;
  let skippedIndexing = false;
  let runFailed = false;
  try {
    if (mode === "full") {
      churnMode = "full";
      if (!quiet) console.log("  Full rebuild requested...");
      const collectStart = performance.now();
      const files = collectFiles(context);
      if (options.mode === "files") {
        const discovered = new Set(files);
        for (const path of options.files ?? []) {
          if (
            discovered.has(path) ||
            !existsSync(resolve(config.root, path)) ||
            !isIndexableProjectPath(config.root, path)
          ) {
            continue;
          }
          discovered.add(path);
          files.push(path);
        }
      }
      const collectMs = performance.now() - collectStart;
      beginIndexRebuild(db, config.ephemeral);
      const run = await indexFiles(
        db,
        files,
        true,
        undefined,
        {
          quiet,
          performance: wantPerformance,
          collectMs,
          commit,
          discardLegacyChurn: options.discardLegacyChurn === true,
        },
        context,
      );
      result = {
        mode: "full",
        indexed: run.indexed,
        skipped: run.skipped,
        elapsedMs: run.elapsedMs,
        stats: run.stats,
      };
    } else if (mode === "files") {
      const targetFiles = options.files ?? [];
      if (targetFiles.length === 0) {
        churnMode = "idle";
        skippedIndexing = true;
        result = {
          mode: "files",
          indexed: 0,
          skipped: 0,
          elapsedMs: 0,
          stats: emptyStats(),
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
          wantPerformance,
        );
        result = {
          mode: "files",
          indexed: run.indexed,
          skipped: run.skipped,
          elapsedMs: run.elapsedMs,
          stats: run.stats,
        };
      }
    } else {
      // getChangedFiles reads `meta`; the up-front createSchema above covers it.
      const diff = getChangedFiles(db, config, tree);
      if (diff) {
        warnUnreadableFiles(diff.unreadable ?? []);
        if (!quiet) {
          console.log(
            `  Incremental: ${diff.changed.length} changed, ${diff.deleted.length} deleted`,
          );
        }
        if (diff.changed.length > 0 || diff.deleted.length > 0) {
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
              performance: wantPerformance,
              deletedPaths: diff.deleted,
              commit,
            },
            context,
          );
          result = {
            mode: "incremental",
            indexed: run.indexed,
            skipped: run.skipped,
            elapsedMs: run.elapsedMs,
            stats: run.stats,
            ...(diff.changed.length === 0 ? { idle: true } : {}),
          };
        } else {
          churnMode = "idle";
          skippedIndexing = true;
          if (!quiet) console.log("  Index is up to date");
          result = {
            mode: "incremental",
            indexed: 0,
            skipped: 0,
            elapsedMs: 0,
            stats: fetchTableStats(db),
            idle: true,
          };
        }
      } else {
        churnMode = "full";
        if (!quiet) {
          console.log(
            "  No previous index or incompatible history, doing full rebuild...",
          );
        }
        const fallbackCollectStart = performance.now();
        const files = collectFiles(context);
        const fallbackCollectMs = performance.now() - fallbackCollectStart;
        beginIndexRebuild(db, config.ephemeral);
        const run = await indexFiles(
          db,
          files,
          true,
          undefined,
          {
            quiet,
            performance: wantPerformance,
            collectMs: fallbackCollectMs,
            commit,
            discardLegacyChurn: options.discardLegacyChurn === true,
          },
          context,
        );
        result = {
          mode: "full",
          indexed: run.indexed,
          skipped: run.skipped,
          elapsedMs: run.elapsedMs,
          stats: run.stats,
        };
      }
    }
  } catch (error) {
    runFailed = true;
    throw error;
  } finally {
    try {
      reconcileConfigDerivedRules(db, config);
    } catch (reconcileError) {
      // A failed reconcile must not replace the error that actually ended the
      // run; the index is the caller's problem, the rule tables are ours.
      if (!runFailed) throw reconcileError;
      console.error(
        `[rules] reconcile failed after the run errored: ${reconcileError instanceof Error ? reconcileError.message : String(reconcileError)}`,
      );
    }
  }

  const churnChanged = previous?.churn !== fingerprint.churn;
  let churnCurrent = true;
  let churnMs: number | undefined;
  if (options.skipChurn === true && result.mode !== "full") {
    churnCurrent = false;
  } else if (churnMode !== "idle" || churnChanged || previous === undefined) {
    const churn = refreshFileChurn(db, {
      quiet,
      mode: churnChanged ? "full" : churnMode,
      changedPaths: churnChangedPaths,
      projectRoot: config.root,
      halfLifeDays: config.churn.halfLifeDays,
      since: config.churn.since,
      churnFile: config.churn.file,
    });
    churnCurrent = churn.ok || (head === "" && config.churn.file === null);
    churnMs = churn.elapsedMs;
    if (wantPerformance && !quiet && churn.elapsedMs > 0) {
      console.error(`[churn] ingest: ${churn.elapsedMs}ms`);
    }
  }
  if (skippedIndexing && wantPerformance) {
    patchPerformanceJsonWithChurn(churnMs ?? 0, NOTHING_INDEXED);
  } else if (churnMs !== undefined) {
    patchPerformanceJsonWithChurn(churnMs);
  }
  const resolutionCoverage = computeResolutionCoverage(db, config);
  persistResolutionCoverage(db, resolutionCoverage);
  const stats = fetchTableStats(db);
  db.transaction(() => {
    // A targeted run cannot certify discovery or extraction of legacy rows.
    if (result.mode === "incremental")
      setMeta(db, "last_indexed_commit", commit);
    // Every run that wrote rows records what it extracted from, a scoped
    // (`files`) run included: without it a later run cannot see that the
    // resolver inputs moved, and hash-based skipping keeps the stale edges.
    if (
      result.mode === "full" ||
      result.mode === "files" ||
      previous !== undefined
    ) {
      persistIndexFingerprint(db, {
        ...fingerprint,
        churn: churnCurrent ? fingerprint.churn : "",
      });
    }
    // Record the settings this run's clone pass used, so the next run can
    // see a later settings edit (and a full rebuild's dropAll wipe is healed
    // here, after indexFiles reseeded the other clone meta). Only a full
    // rebuild recomputes clones over the whole tree: a scoped (`files`), idle
    // or partial pass must never certify settings, or the next incremental
    // run would see a matching value and keep stale/partial groups.
    // A partial pass under different settings does rewrite the derived groups,
    // so it drops the record: reverting the edit must still force a rebuild.
    const clonesSettings = clonesSettingsValue(config);
    if (result.mode === "full") {
      setMeta(db, META_CLONES_SETTINGS_KEY, clonesSettings);
    } else if (getMeta(db, META_CLONES_SETTINGS_KEY) !== clonesSettings) {
      deleteMeta(db, META_CLONES_SETTINGS_KEY);
    }
    // A rebuild covers the tree, so any earlier scoped bookkeeping is stale.
    if (result.mode === "full") markFullCoverage(db);
  })();
  if (result.mode === "full") endIndexRebuild(db, "COMMIT");
  if (!quiet && result.idle !== true) {
    printResolutionCoverage(resolutionCoverage);
  }
  // Deletion-only runs are idle for churn but still changed the index.
  if (!quiet && (result.idle !== true || deletedCount > 0)) {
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
    stats,
    resolution_coverage: resolutionCoverage,
  };
}
