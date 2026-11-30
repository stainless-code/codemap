import { resolve } from "node:path";

import { z } from "zod";

import {
  ensureEphemeralIndex,
  runEphemeralIndex,
} from "./application/ephemeral";
import type { GateEnvelope, GateFormat } from "./application/gate-engine";
import { queryRows } from "./application/index-engine";
import { readCheapIndexFreshness } from "./application/index-freshness";
import type { IndexFreshness } from "./application/index-freshness";
import { readPreparedQuery } from "./application/query-freshness";
import { runCodemapIndex } from "./application/run-index";
import type { RunIndexOptions } from "./application/run-index";
import { gateArgsSchema, handleGate } from "./application/tool-handlers";
import type { GateArgs } from "./application/tool-handlers";
import type { IndexResult } from "./application/types";
import { loadUserConfig, resolveCodemapConfig } from "./config";
import type { CodemapUserConfig } from "./config";
import {
  closeDb,
  closeEphemeralDatabase,
  EPHEMERAL_NO_AUTO_INDEX_MESSAGE,
  openDb,
} from "./db";
import { configureResolver } from "./resolver";
import {
  getDatabasePath,
  getProjectRoot,
  getStateDir,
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
export type { GateEnvelope, GateFormat } from "./application/gate-engine";
export type { GateArgs } from "./application/tool-handlers";
export type { RunIndexOptions as IndexOptions } from "./application/run-index";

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
   * same recipes, same rows as a normal run.
   *
   * Ephemeral is a process-wide mode: once enabled, every database open in this
   * process lands on the in-memory handle and the persistent index is neither
   * read nor written. Modelled on `codemap query --ephemeral`.
   *
   * Because it is process-wide, a later `createCodemap()` **without**
   * `ephemeral: true` throws instead of silently switching the process (and any
   * ephemeral handle still held) back to `<state-dir>/index.db`. Start a fresh
   * process for an on-disk run.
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
  const ephemeral = options.ephemeral === true;
  if (!ephemeral && isEphemeralMode()) {
    // Ephemeral is process-wide: a persistent re-init would leave any handle
    // the caller still holds reading and writing the on-disk index, which is
    // exactly what the caller asked this process not to touch.
    throw new Error(
      "Codemap: this process is in ephemeral mode; createCodemap() without `ephemeral: true` would switch it back to the on-disk index. Pass `ephemeral: true`, or start a fresh process for an on-disk run.",
    );
  }
  initCodemap(resolveCodemapConfig(root, merged, { ephemeral }));
  configureResolver(getProjectRoot(), getTsconfigPath());
  return new Codemap(merged);
}

/**
 * Handle for SQL queries, gates, and index runs after {@link createCodemap}.
 *
 * Each {@link query} opens the database for that call; {@link index} manages its own open/close lifecycle.
 */
export class Codemap {
  /** Resolved user config, kept so a per-call `ephemeral` can re-init in memory. */
  readonly #userConfig: CodemapUserConfig;

  /** @internal Created by {@link createCodemap}; not a public constructor. */
  constructor(userConfig: CodemapUserConfig = {}) {
    this.#userConfig = userConfig;
  }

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
   * Switch this process to ephemeral mode (idempotent, never reverts).
   * See {@link CodemapInitOptions.ephemeral}.
   */
  #enableEphemeral(): void {
    if (isEphemeralMode()) return;
    initCodemap(
      resolveCodemapConfig(getProjectRoot(), this.#userConfig, {
        stateDir: getStateDir(),
        ephemeral: true,
      }),
    );
    configureResolver(getProjectRoot(), getTsconfigPath());
  }

  /**
   * Run a read-only SQL statement against the current index without refreshing it.
   *
   * @param sql - Valid SQLite for the Codemap schema.
   * @returns Result rows from `better-sqlite3`-style `.all()`.
   * @throws On invalid SQL or database errors (same as `better-sqlite3`), and in
   * ephemeral mode when the in-memory index does not exist yet (never built, or
   * discarded by {@link close}) — a synchronous read cannot wait for a build, so
   * use {@link queryAsync} or call {@link index} first.
   */
  query(sql: string): unknown[] {
    return queryRows(sql);
  }

  /**
   * Build or refresh the index if needed, then run a read-only SQL query.
   * Set config `autoIndex: false` or pass `{ noAutoIndex: true }` to query the existing index.
   *
   * In ephemeral mode (see {@link CodemapInitOptions.ephemeral}) the in-memory
   * index is built on first use; nothing is written to disk.
   *
   * @throws When `noAutoIndex` is set in ephemeral mode: an in-memory run has no
   * existing index to read without building one, the same combination the CLI
   * refuses as `--ephemeral --no-auto-index`.
   */
  async queryAsync(
    sql: string,
    options?: { noAutoIndex?: boolean; ephemeral?: boolean },
  ): Promise<{
    rows: unknown[];
    index_freshness: IndexFreshness | null;
  }> {
    if (options?.ephemeral === true) this.#enableEphemeral();
    if (isEphemeralMode()) {
      // There is no existing in-memory index to read without building, so the
      // parser's refusal of `--ephemeral --no-auto-index` applies here too.
      if (options?.noAutoIndex === true) {
        throw new Error(EPHEMERAL_NO_AUTO_INDEX_MESSAGE);
      }
      await ensureEphemeralIndex();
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
   */
  gate(options?: GateArgs & { format?: "json" }): Promise<GateEnvelope>;
  gate(options: GateArgs & { format: GateFormat }): Promise<string>;
  gate(options: GateArgs): Promise<GateEnvelope | string>;
  async gate(options: GateArgs = {}): Promise<GateEnvelope | string> {
    const result = await handleGate(z.object(gateArgsSchema).parse(options));
    if (!result.ok) throw new Error(result.error);
    return result.payload;
  }

  /**
   * Refresh the index: incremental (git-based), full, or targeted file list.
   * In ephemeral mode the rows land in the in-memory database and are discarded
   * when the process ends.
   *
   * @param options - See {@link RunIndexOptions}.
   */
  async index(
    options: RunIndexOptions & { ephemeral?: boolean } = {},
  ): Promise<IndexResult> {
    if (options.ephemeral === true) this.#enableEphemeral();
    // In ephemeral mode the shared in-memory handle *is* the index, so this run
    // goes through the same serialization and build marker as the first-use
    // build behind `queryAsync()`: it waits for a build already running,
    // publishes its own, clears the marker before mutating and restores it only
    // on success. A failed rebuild therefore leaves the handle unbuilt and the
    // next query rebuilds instead of trusting partial rows.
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
   */
  close(): void {
    if (!isEphemeralMode()) return;
    // The build marker lives on the handle, so discarding the handle is enough:
    // the next query rebuilds instead of trusting a marker for a gone database.
    closeEphemeralDatabase();
  }
}

export { runCodemapIndex };
