import { resolve } from "node:path";

import {
  assertEphemeralReadable,
  closeEphemeral,
  ensureEphemeralIndexInOperation,
  runEphemeralIndex,
  runExclusive,
} from "./application/ephemeral";
import type { GateEnvelope, GateFormat } from "./application/gate-engine";
import { formatGateResult } from "./application/gate-engine";
import { withQueryTables } from "./application/hits-table";
import { queryRows } from "./application/index-engine";
import { readCheapIndexFreshness } from "./application/index-freshness";
import type { IndexFreshness } from "./application/index-freshness";
import { assertSingleQueryStatement } from "./application/query-errors";
import { readPreparedQuery } from "./application/query-freshness";
import { assertAdHocSqlAllowed } from "./application/recipes-loader";
import { indexProject, runCodemapIndex } from "./application/run-index";
import type { RunIndexOptions } from "./application/run-index";
import { readsChurn } from "./application/scoped-index";
import { gateArgsSchema, runPreparedGate } from "./application/tool-handlers";
import type { GateArgs } from "./application/tool-handlers";
import type { IndexResult } from "./application/types";
import { loadUserConfig, resolveCodemapConfig } from "./config";
import { parseCodemapUserConfig } from "./config-schema";
import type { CodemapUserConfig } from "./config-schema";
import { EPHEMERAL_NO_AUTO_INDEX_MESSAGE } from "./db";
import { configureResolver } from "./resolver";
import {
  getDatabasePath,
  getProjectRoot,
  getTsconfigPath,
  initCodemap,
  isEphemeralMode,
} from "./runtime";

export type {
  IndexResult,
  IndexRunStats,
  IndexTableStats,
} from "./application/types";
export type { IndexFreshness } from "./application/index-freshness";
export type {
  IndexCoverage,
  IndexCoverageState,
} from "./application/index-coverage";
export type {
  GateChange,
  GateChanges,
  GateSetting,
  GateSettingChange,
  GateTrial,
} from "./application/gate-changes";
export type {
  BrokenGate,
  CountedGate,
  GateEnvelope,
  GateFormat,
} from "./application/gate-engine";
export type { GateArgs } from "./application/tool-handlers";
export type { RunIndexOptions as IndexOptions } from "./application/run-index";
/**
 * Database handle returned by `openDb()`; use with {@link runCodemapIndex} in advanced scenarios.
 */
export type { CodemapDatabase } from "./db";

/**
 * Options for {@link createCodemap}.
 *
 * @property root - Project root. When omitted: `CODEMAP_ROOT`, then `process.cwd()`.
 * @property configFile - Explicit path to `.codemap/config.{ts,js,json}` (same as CLI `--config`).
 * @property config - Inline overrides merged on top of the file-based config from the project root.
 */
export interface CodemapInitOptions {
  root?: string;
  configFile?: string;
  config?: CodemapUserConfig;
  /**
   * Index and query in an in-memory SQLite database and write nothing to
   * `<state-dir>` — no `index.db`, no WAL/SHM sidecars, no lock, no `.gitignore`
   * or config reconciliation, no baselines, no recipe recency. Same schema,
   * same recipes, and the same rows a normal run gets for everything the index
   * pipeline rebuilds from source and git history.
   *
   * Coverage is the exception: an ephemeral run neither reads nor writes the
   * persistent index, so rows written by `codemap ingest-coverage` are absent,
   * and coverage recipes report no measured coverage (for example,
   * `exports-by-coverage` lists nothing).
   *
   * Ephemeral is a process-wide mode chosen here: once enabled, every database
   * open in this process lands on the in-memory handle and the persistent index
   * is neither read nor written. Modelled on `codemap query --ephemeral`.
   *
   * Because it is process-wide, the mode cannot change later — a
   * `createCodemap()` **without** `ephemeral: true` after an ephemeral one (and
   * the reverse) throws instead of silently switching the process back. Start a
   * fresh process for the other mode.
   */
  ephemeral?: boolean;
}

/**
 * Programmatic entry point: loads config, initializes the process runtime, configures the import resolver,
 * and returns a {@link Codemap} handle.
 *
 * @remarks
 * One project root per process: a second `createCodemap()` with a different `root` throws.
 * Re-initializing the same root is allowed. Indexing the commit of a `--base` is the only
 * production path that may temporarily switch roots.
 *
 * Invalid project config (unknown keys, wrong types) throws at load time via the same
 * schema as {@link parseCodemapUserConfig}.
 */
export async function createCodemap(
  options: CodemapInitOptions = {},
): Promise<Codemap> {
  const envRoot = process.env.CODEMAP_ROOT;
  const root =
    options.root !== undefined
      ? resolve(options.root)
      : envRoot
        ? resolve(envRoot)
        : process.cwd();

  const loaded = await loadUserConfig(root, options.configFile);
  const overrides = options.config && parseCodemapUserConfig(options.config);
  const merged = parseCodemapUserConfig({ ...loaded, ...overrides });
  const nextConfig = resolveCodemapConfig(root, merged, {
    ephemeral: options.ephemeral === true,
    configFile: options.configFile,
    overrides,
  });
  // Ephemeral state is one in-memory handle keyed to the config, so installing
  // a new config is what makes the next open replace that handle.
  if (options.ephemeral === true || isEphemeralMode()) {
    await runExclusive(() => initCodemap(nextConfig));
  } else {
    initCodemap(nextConfig);
  }
  configureResolver(getProjectRoot(), getTsconfigPath());
  return new Codemap();
}

const readRows = (sql: string): unknown[] =>
  withQueryTables(sql, undefined, () => queryRows(sql));

/**
 * Handle for SQL queries, gates, and index runs after {@link createCodemap}.
 *
 * Each {@link query} opens the database for that call; {@link index} manages its own open/close lifecycle.
 */
export class Codemap {
  /** @internal Created by {@link createCodemap}; not a public constructor. */
  constructor() {}

  /**
   * Absolute project root (from resolved config).
   */
  get root(): string {
    return getProjectRoot();
  }

  /**
   * Absolute path to the SQLite index file (e.g. `.codemap/index.db`), or
   * `":memory:"` for an ephemeral handle.
   */
  get databasePath(): string {
    return getDatabasePath();
  }

  /** True when this handle indexes and queries entirely in memory. */
  get ephemeral(): boolean {
    return isEphemeralMode();
  }

  /**
   * Run a read-only SQL statement against the current index without refreshing it.
   *
   * @param sql - Valid SQLite for the Codemap schema.
   * @returns Result rows from `better-sqlite3`-style `.all()`.
   * @throws On invalid SQL or database errors (same as `better-sqlite3`), and in
   * ephemeral mode when the in-memory index is not readable right now — never
   * built, discarded by {@link close}, or being rewritten by a run in flight. A
   * synchronous read cannot wait, so use {@link queryAsync} in ephemeral mode.
   */
  query(sql: string): unknown[] {
    if (isEphemeralMode()) assertEphemeralReadable();
    return readRows(sql);
  }

  /**
   * Build or refresh the index if needed, then run a read-only SQL query.
   * Set config `autoIndex: false` or pass `{ noAutoIndex: true }` to query the existing index.
   *
   * In ephemeral mode (see {@link CodemapInitOptions.ephemeral}) the in-memory
   * index is built on first use; nothing is written to disk. The build and the
   * read run as one operation, serialized with every other ephemeral operation
   * in the process.
   *
   * @throws When `noAutoIndex` is set in ephemeral mode: an in-memory run has no
   * existing index to read without building one, the same combination the CLI
   * refuses as `--ephemeral --no-auto-index`.
   */
  async queryAsync(
    sql: string,
    options?: { noAutoIndex?: boolean },
  ): Promise<{
    rows: unknown[];
    index_freshness: IndexFreshness | null;
  }> {
    if (isEphemeralMode()) {
      if (options?.noAutoIndex === true) {
        throw new Error(EPHEMERAL_NO_AUTO_INDEX_MESSAGE);
      }
      // Both refusals follow from the text alone: check the SQL before the
      // queue and the build.
      assertAdHocSqlAllowed(sql);
      assertSingleQueryStatement(sql);
      // Build (if needed) and read as one queued operation: a queue entry
      // cannot see a half-written index, and a build queued behind this one
      // cannot drop rows under the read.
      return runExclusive(async () => {
        await ensureEphemeralIndexInOperation();
        return {
          rows: readRows(sql),
          index_freshness: readCheapIndexFreshness(),
        };
      });
    }
    return readPreparedQuery(
      (freshness) => ({
        rows: this.query(sql),
        index_freshness: freshness ?? readCheapIndexFreshness(),
      }),
      { noAutoIndex: options?.noAutoIndex, readsChurn: readsChurn({ sql }) },
    );
  }

  /**
   * Evaluate configured gates. JSON returns the same verdict as `codemap gate --json`.
   * A failed gate is part of the verdict, and so is one that can't run, such as
   * one with a broken query: its `error` says why. Invalid inputs throw.
   *
   * With `base`, the gates, limits and project recipes come from the merge base
   * of that ref and `HEAD`, and `changes` says what the working tree does to
   * them. Settings passed to {@link createCodemap} win over both versions.
   *
   * In persistent mode this builds or refreshes the index like
   * {@link queryAsync} before evaluating, unless config `autoIndex: false` or
   * `{ noAutoIndex: true }` is set. In that case the existing index is read and
   * the returned JSON envelope carries `index_freshness` when the index was
   * refreshed or a staleness warning applies. A missing index is refused.
   *
   * In ephemeral mode this runs as one queued operation, so a gate never reads
   * an index a run is rewriting — and, like {@link queryAsync}, it builds the
   * in-memory index when the handle holds none.
   */
  gate(
    options?: GateArgs & { format?: "json"; noAutoIndex?: boolean },
  ): Promise<GateEnvelope & { index_freshness?: IndexFreshness }>;
  gate(
    options: GateArgs & { format: GateFormat; noAutoIndex?: boolean },
  ): Promise<string>;
  gate(
    options: GateArgs & { noAutoIndex?: boolean },
  ): Promise<GateEnvelope | string>;
  async gate(
    options: GateArgs & { noAutoIndex?: boolean } = {},
  ): Promise<(GateEnvelope & { index_freshness?: IndexFreshness }) | string> {
    const { noAutoIndex = false, ...rest } = options;
    const args = gateArgsSchema.parse(rest);
    const outcome = await runPreparedGate(args, {
      noAutoIndex,
      noAutoIndexFlagName: "noAutoIndex",
    });
    const { format = "json" } = args;
    if (format !== "json") {
      return formatGateResult(outcome.envelope, format);
    }
    return outcome.freshness === null
      ? outcome.envelope
      : { ...outcome.envelope, index_freshness: outcome.freshness };
  }

  /**
   * Refresh the index: incremental (git-based), full, or targeted file list.
   * In ephemeral mode the rows land in the in-memory database and are discarded
   * when the process ends.
   *
   * @param options - See {@link RunIndexOptions}.
   */
  async index(options: RunIndexOptions = {}): Promise<IndexResult> {
    // In ephemeral mode the shared in-memory handle *is* the index, so this run
    // queues behind any other ephemeral operation instead of racing it. A
    // failed run leaves the handle unbuilt, so the next read rebuilds instead
    // of trusting partial rows.
    if (isEphemeralMode()) return runEphemeralIndex(options);
    return indexProject(options);
  }

  /**
   * Discard the ephemeral in-memory database now instead of at process exit.
   * No-op outside ephemeral mode. The next call builds a fresh in-memory index.
   *
   * A close issued while an ephemeral operation is in flight lands after that
   * operation finishes, so an `index()` already running is not killed
   * mid-flight. The method stays synchronous, so a queued close's failure is not
   * thrown here: use {@link closeAsync} to observe it. It is never an unhandled
   * rejection.
   */
  close(): void {
    void this.closeAsync().catch(() => {});
  }

  /**
   * Discard the ephemeral in-memory database and wait for the queued close.
   *
   * Same lifecycle as {@link close}, but the returned promise settles with the
   * close, so a failure is reported instead of dropped. No-op outside ephemeral
   * mode.
   */
  async closeAsync(): Promise<void> {
    await closeEphemeral();
  }
}

export { runCodemapIndex };
