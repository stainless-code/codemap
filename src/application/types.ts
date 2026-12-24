import type { IndexPhase } from "./phase-recorder";
import type { ResolutionCoverage } from "./resolution-coverage";

/**
 * Row counts per table after an index run (mirrors CLI summary output). Keys
 * use the **SQLite table names** (snake_case: `type_members`, `css_vars`,
 * `css_classes`, `css_keyframes`) so the same identifiers work directly in
 * `SELECT … FROM <key>` queries.
 */
export interface IndexTableStats extends Record<string, number> {
  files: number;
  symbols: number;
  imports: number;
  exports: number;
  components: number;
  dependencies: number;
  markers: number;
  type_members: number;
  type_heritage: number;
  calls: number;
  css_vars: number;
  css_classes: number;
  css_keyframes: number;
  scopes: number;
  references: number;
  bindings: number;
  import_specifiers: number;
  function_params: number;
  runtime_markers: number;
  test_suites: number;
  re_export_chains: number;
  module_cycles: number;
  dynamic_imports: number;
  file_metrics: number;
  file_churn: number;
}

/**
 * Time and peak memory of each phase, emitted when `--performance` is set.
 * Top-10 slowest files are surfaced for quick triage of pathological inputs
 * (giant generated files, regex-heavy fixtures, etc.).
 */
export interface IndexPerformanceReport {
  /** Time to glob the project root and collect candidate paths. */
  collect_ms: number;
  /**
   * Time the main thread parsed or waited for parsed files. A full rebuild
   * parses the next batch while it inserts the previous one, and that time
   * counts as insert.
   */
  parse_ms: number;
  /** Bulk SQL INSERT time on the main thread. */
  insert_ms: number;
  /** Deferred B-tree build via `CREATE INDEX` (full rebuild only). */
  index_create_ms: number;
  /**
   * `resolveBindings` + `persistBindings` wall; scoped to affected files on
   * incremental runs.
   */
  bindings_ms: number;
  /**
   * `persistModuleCycles` wall; recomputes cycles on full rebuilds and when
   * an update changed an import.
   */
  module_cycles_ms: number;
  /**
   * `persistReExportChains` wall; recomputes chains on full rebuilds and
   * when an update changed an export.
   */
  re_export_chains_ms: number;
  /** `resolveTypeHeritage` + persist wall. */
  heritage_ms: number;
  /** Resolution of call targets, and heuristic calls when enabled. */
  calls_ms: number;
  /** `persistCloneDetection` wall; 0 when clones are disabled. */
  clones_ms: number;
  /** `refreshFileChurn` wall (every index pass). */
  churn_ms: number;
  /** Row counts and resolution coverage for the summary. */
  stats_ms: number;
  /** Publishing a full rebuild; 0 for other runs. */
  commit_ms: number;
  /** Time of the run that belongs to no other phase. */
  other_ms: number;
  /**
   * The whole run: the sum of all phases, `collect_ms`, `churn_ms` and
   * `other_ms` included.
   */
  run_ms: number;
  /**
   * `indexFiles` wall-clock — `parse + insert + index_create + DDL + bindings
   * + module_cycles + re_export_chains + heritage_ms + calls_ms + clones_ms`.
   * Does **not** include `collect_ms`, `churn_ms` and `commit_ms`, which happen
   * outside `indexFiles`; the end-to-end run wall is `run_ms`.
   */
  total_ms: number;
  /**
   * Highest resident memory during each phase: this process with its worker
   * threads, plus its child processes where `ps` is usable. 0 for a phase
   * that did not run.
   */
  peak_memory_bytes: Record<IndexPhase, number>;
  /** Up to 10 files with the highest per-file parse time, descending. */
  slowest_files: { path: string; parse_ms: number }[];
}

/**
 * Per-run counters; see {@link IndexResult} for the public shape returned
 * from indexing APIs.
 */
export interface IndexRunStats {
  /** Number of files written or re-indexed in this run. */
  indexed: number;
  /** Files whose `content_hash` matched the index (no work done). */
  skipped: number;
  /** Wall-clock time for the indexing pipeline, in milliseconds. */
  elapsedMs: number;
  /**
   * `true` if this run dropped and rebuilt all tables; `false` for
   * incremental / targeted.
   */
  fullRebuild: boolean;
  /** Row counts per table after the run completed. */
  stats: IndexTableStats;
}

/**
 * Outcome of `Codemap#index` or `runCodemapIndex` (CLI and programmatic
 * index runs).
 */
export interface IndexResult {
  /** How the index was updated. */
  mode: "full" | "incremental" | "files";
  /** Files written or re-indexed in this run. */
  indexed: number;
  /** Files skipped (unchanged hash). */
  skipped: number;
  /** Wall-clock time for the indexing pipeline, in milliseconds. */
  elapsedMs: number;
  /** Row counts per table after the run completed. */
  stats: IndexTableStats;
  /**
   * Import resolution counts and the specifiers most often unresolved or
   * resolved to files outside the index. Same snapshot as `context` and
   * `index_freshness`.
   */
  resolution_coverage: ResolutionCoverage;
  /**
   * Set when no file bodies were indexed (already fresh, empty `files`
   * list, or deletions-only pass).
   */
  idle?: boolean;
}

/** An update that ran before an answer: nothing there shows the row counts. */
export type IndexRefresh = Omit<IndexResult, "stats">;
