import { resolve } from "node:path";

import { z } from "zod";

import {
  assertEphemeralReadable,
  closeEphemeral,
  ensureEphemeralIndexInOperation,
  runEphemeralIndex,
  runExclusive,
} from "./application/ephemeral";
import type { GateEnvelope, GateFormat } from "./application/gate-engine";
import {
  assertBaseSnapshotGateAllowed,
  findScopedGate,
  requireGateBase,
} from "./application/gate-engine";
import { queryRows } from "./application/index-engine";
import { readCheapIndexFreshness } from "./application/index-freshness";
import type { IndexFreshness } from "./application/index-freshness";
import { assertSingleQueryStatement } from "./application/query-errors";
import { readPreparedQuery } from "./application/query-freshness";
import { assertAdHocSqlAllowed } from "./application/recipes-loader";
import { runCodemapIndex } from "./application/run-index";
import type { RunIndexOptions } from "./application/run-index";
import { gateArgsSchema, handleGate } from "./application/tool-handlers";
import type { GateArgs } from "./application/tool-handlers";
import type { IndexResult } from "./application/types";
import { loadUserConfig, resolveCodemapConfig } from "./config";
import type { CodemapUserConfig } from "./config";
import { closeDb, EPHEMERAL_NO_AUTO_INDEX_MESSAGE, openDb } from "./db";
import { configureResolver } from "./resolver";
import {
  getCodemapConfig,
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
export type { GateEnvelope, GateFormat } from "./application/gate-engine";
export type { GateArgs } from "./application/tool-handlers";
export type { RunIndexOptions as IndexOptions } from "./application/run-index";
/**
 * A full rebuild stopped before dropping anything because a legacy `file_churn`
 * row could not be replaced by the churn refresh this rebuild runs. `message` is
 * the whole recovery path; the index is untouched. Exported so SDK callers can
 * discriminate the refusal from other index failures by type, not message text.
 */
export { LegacyChurnRefusalError } from "./application/index-engine";

/**
 * Database handle returned by `openDb()`; use with {@link runCodemapIndex} in advanced scenarios.
 */
export type { CodemapDatabase } from "./db";

/**
 * Options for {@link createCodemap}.
 *
 * @property root - Project root. When omitted: `CODEMAP_ROOT` or `CODEMAP_TEST_BENCH`, then `process.cwd()`.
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
   * Rows ingested out of band are the exception: an ephemeral run neither reads
   * nor writes the persistent index, so rows written by `codemap ingest-churn` /
   * `codemap ingest-coverage` are absent, and coverage recipes report no
   * measured coverage (for example, `worst-covered-exports` lists exports at 0%).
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
 * Re-initializing the same root is allowed. Audit `--base` worktree reindex is the only
 * production path that may temporarily switch roots.
 *
 * Invalid project config (unknown keys, wrong types) throws at load time via the same
 * schema as {@link parseCodemapUserConfig}.
 */
export async function createCodemap(
  options: CodemapInitOptions = {},
): Promise<Codemap> {
  const envRoot = process.env.CODEMAP_ROOT ?? process.env.CODEMAP_TEST_BENCH;
  const root =
    options.root !== undefined
      ? resolve(options.root)
      : envRoot
        ? resolve(envRoot)
        : process.cwd();

  const loaded = await loadUserConfig(root, options.configFile);
  const merged: CodemapUserConfig = {
    ...loaded,
    ...options.config,
  };
  // The mode guards (leave ephemeral, enter ephemeral, one root per process)
  // live in `initCodemap` so the CLI / MCP / HTTP boot path gets them too.
  const nextConfig = resolveCodemapConfig(root, merged, {
    ephemeral: options.ephemeral === true,
  });
  // Ephemeral state is one in-memory handle keyed to the config, so installing
  // a new config is what makes the next open replace that handle. A re-init is
  // therefore an ephemeral operation like any other: queue it, or it could swap
  // the handle out from under a build that is already running.
  if (options.ephemeral === true || isEphemeralMode()) {
    await runExclusive(() => initCodemap(nextConfig));
  } else {
    initCodemap(nextConfig);
  }
  configureResolver(getProjectRoot(), getTsconfigPath());
  return new Codemap();
}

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
    return queryRows(sql);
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
      // There is no existing in-memory index to read without building, so the
      // parser's refusal of `--ephemeral --no-auto-index` applies here too.
      if (options?.noAutoIndex === true) {
        throw new Error(EPHEMERAL_NO_AUTO_INDEX_MESSAGE);
      }
      // Both refusals follow from the text alone: check the SQL before the
      // queue and the build, the order `codemap query --ephemeral` uses, so bad
      // SQL costs one scan instead of a whole index.
      assertAdHocSqlAllowed(sql);
      assertSingleQueryStatement(sql);
      // Build (if needed) and read as one queued operation: a queue entry
      // cannot see a half-written index, and a build queued behind this one
      // cannot drop rows under the read.
      return runExclusive(async () => {
        await ensureEphemeralIndexInOperation();
        return {
          rows: queryRows(sql),
          index_freshness: readCheapIndexFreshness(),
        };
      });
    }
    return readPreparedQuery(
      (freshness) => ({
        rows: this.query(sql),
        index_freshness: freshness ?? readCheapIndexFreshness(),
      }),
      options?.noAutoIndex,
    );
  }

  /**
   * Evaluate configured gates. JSON returns the same verdict as `codemap gate --json`.
   * A failed gate is part of the verdict. Invalid inputs or queries throw.
   *
   * In ephemeral mode this runs as one queued operation, so a gate never reads
   * an index a run is rewriting — and, like {@link queryAsync}, it builds the
   * in-memory index when the handle holds none.
   */
  gate(options?: GateArgs & { format?: "json" }): Promise<GateEnvelope>;
  gate(options: GateArgs & { format: GateFormat }): Promise<string>;
  gate(options: GateArgs): Promise<GateEnvelope | string>;
  async gate(options: GateArgs = {}): Promise<GateEnvelope | string> {
    const args = z.object(gateArgsSchema).parse(options);
    const run = async (): Promise<GateEnvelope | string> => {
      // A queued operation can wait for a build, so a fresh ephemeral handle
      // answers with a verdict instead of the not-built refusal a synchronous
      // read gets. Every argument check runs first, before the build: a scoped
      // gate set without `base`, and a set that would snapshot the base, are
      // both refused from the config alone, and that refusal is final — the
      // build it would otherwise pay for is a whole index.
      if (isEphemeralMode()) {
        const gates = getCodemapConfig().gates;
        const scoped = findScopedGate(gates);
        if (scoped !== undefined) requireGateBase(scoped, args.base);
        assertBaseSnapshotGateAllowed(gates, args.base);
        await ensureEphemeralIndexInOperation();
      }
      const result = await handleGate(args);
      if (!result.ok) throw new Error(result.error);
      return result.payload;
    };
    if (isEphemeralMode()) return runExclusive(run);
    await readPreparedQuery(() => null);
    return run();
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
    const db = openDb();
    try {
      return await runCodemapIndex(db, options);
    } finally {
      closeDb(db);
    }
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
    // Fire-and-forget: the attached handler keeps a queued failure from
    // becoming an unhandled rejection, and `closeAsync()` is where a caller
    // reports it.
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
