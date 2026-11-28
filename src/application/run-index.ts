import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, normalize, resolve, sep } from "node:path";

import {
  createSchema,
  openDb,
  closeDb,
  getMeta,
  META_FTS5_ENABLED_KEY,
  reconcileBoundaryRules,
  schemaNeedsRebuild,
  setMeta,
} from "../db";
import type { CodemapDatabase } from "../db";
import { refreshFileChurn } from "./churn-ingest";
import type { ChurnRefreshMode } from "./churn-ingest";
import {
  collectFiles,
  fetchTableStats,
  getChangedFiles,
  indexFiles,
  runtimeIndexContext,
  targetedReindex,
} from "./index-engine";
import type { IndexContext } from "./index-engine";
import {
  acquireIndexLock,
  indexLockPath,
  waitForIndexLock,
} from "./index-lock";
import {
  computeResolutionCoverage,
  persistResolutionCoverage,
} from "./resolution-coverage";
import type { ResolutionCoverage } from "./resolution-coverage";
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

function patchPerformanceJsonWithChurn(churnMs: number): void {
  const perfJsonPath = process.env.CODEMAP_PERFORMANCE_JSON;
  if (perfJsonPath === undefined || perfJsonPath === "") return;
  try {
    if (!existsSync(perfJsonPath)) {
      writeFileSync(
        perfJsonPath,
        JSON.stringify({ churn_ms: churnMs } satisfies Pick<
          IndexPerformanceReport,
          "churn_ms"
        >),
      );
      return;
    }
    const perf = JSON.parse(
      readFileSync(perfJsonPath, "utf-8"),
    ) as IndexPerformanceReport;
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
   * All paths are forwarded as-is; non-standard extensions are indexed as text.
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
    return withIndexLock(indexContext, () =>
      runCodemapIndexBody(db, options, indexContext),
    );
  });
}

function enqueueIndexRun<T>(operation: () => Promise<T>): Promise<T> {
  const run = indexRunChain.then(operation);
  indexRunChain = run.then(
    () => {},
    () => {},
  );
  return run;
}

async function withIndexLock<T>(
  context: IndexContext,
  operation: () => Promise<T>,
): Promise<T> {
  const release = acquireIndexLock(context.config.stateDir);
  try {
    return await operation();
  } finally {
    release();
  }
}

/** Recheck after locking in case another process refreshed the index. */
export function runCodemapIndexIfNeeded(
  selectMode: () => "full" | "incremental" | undefined,
): Promise<IndexResult | null> {
  return enqueueIndexRun(async () => {
    const context = runtimeIndexContext();
    const { stateDir } = context.config;
    const lockPath = indexLockPath(stateDir);
    if (
      !existsSync(lockPath) &&
      selectMode() === undefined &&
      !existsSync(lockPath)
    ) {
      return null;
    }
    const release = await waitForIndexLock(stateDir);
    try {
      const mode = selectMode();
      if (mode === undefined) return null;
      const db = openDb();
      try {
        return await runCodemapIndexBody(db, { mode, quiet: true }, context);
      } finally {
        closeDb(db);
      }
    } finally {
      release();
    }
  });
}

async function runCodemapIndexBody(
  db: CodemapDatabase,
  options: RunIndexOptions,
  context: IndexContext,
): Promise<IndexResult> {
  const { config } = context;
  const quiet = options.quiet ?? false;
  const startedAt = performance.now();
  let mode: IndexMode = options.mode ?? "incremental";

  const wantPerformance = options.performance === true;

  if (schemaNeedsRebuild(db)) {
    mode = "full";
    if (!quiet) console.error("  Index schema changed, rebuilding...");
  } else if (mode !== "full") {
    // The toggle check reads meta, which may not exist on a fresh database.
    createSchema(db);
    if (detectFts5ToggleChange(db, config.fts5)) mode = "full";
  }

  // Boundary rules track the resolved config exactly. The reconciler runs in
  // `finally` because full rebuild calls `dropAll` inside `indexFiles` which
  // wipes `boundary_rules` (config-derived); reconciling AFTER the index
  // pipeline returns survives that drop on every code path.
  let result: Omit<IndexResult, "resolution_coverage">;
  let churnMode: ChurnRefreshMode = "full";
  let churnChangedPaths: string[] | undefined;
  let deletedCount = 0;
  try {
    if (mode === "full") {
      churnMode = "full";
      if (!quiet) console.log("  Full rebuild requested...");
      const collectStart = performance.now();
      const files = collectFiles(context);
      if (options.mode === "files") {
        const discovered = new Set(files);
        for (const target of options.files ?? []) {
          if (isAbsolute(target)) continue;
          const path = normalize(target).split(sep).join("/");
          if (
            path === ".." ||
            path.startsWith("../") ||
            discovered.has(path) ||
            !existsSync(resolve(config.root, path))
          ) {
            continue;
          }
          discovered.add(path);
          files.push(path);
        }
      }
      const collectMs = performance.now() - collectStart;
      const run = await indexFiles(
        db,
        files,
        true,
        undefined,
        {
          quiet,
          performance: wantPerformance,
          collectMs,
          commit: options.commit,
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
      const diff = getChangedFiles(db, config);
      if (diff) {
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
        const run = await indexFiles(
          db,
          files,
          true,
          undefined,
          {
            quiet,
            performance: wantPerformance,
            collectMs: fallbackCollectMs,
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
  } finally {
    const boundaryRulesTable = db
      .query(
        "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'boundary_rules'",
      )
      .get();
    if (boundaryRulesTable) reconcileBoundaryRules(db, config.boundaries);
  }

  const churn = refreshFileChurn(db, {
    quiet,
    mode: churnMode,
    changedPaths: churnChangedPaths,
    projectRoot: config.root,
    halfLifeDays: config.churn.halfLifeDays,
    since: config.churn.since,
    churnFile: config.churn.file,
  });
  patchPerformanceJsonWithChurn(churn.elapsedMs);
  if (wantPerformance && !quiet && churn.elapsedMs > 0) {
    console.error(`[churn] ingest: ${churn.elapsedMs}ms`);
  }
  const resolutionCoverage = computeResolutionCoverage(db, config);
  persistResolutionCoverage(db, resolutionCoverage);
  const stats = fetchTableStats(db);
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
