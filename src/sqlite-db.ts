import { accessSync, constants, existsSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";

import { getDatabasePath } from "./runtime";
import { retrySqliteBusy } from "./sqlite-busy";
import { hasMultipleStatements } from "./sqlite-statements";

const require = createRequire(import.meta.url);

/**
 * Node before 22.14, and 23.0 to 23.5, segfault when better-sqlite3's native
 * module loads (verified through the latest 13.2.0).
 * Bun loads `bun:sqlite` instead and is unaffected.
 */
export function unsupportedNodeMessage(
  version: string,
  isBun: boolean,
): string | null {
  if (isBun) return null;
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (m === null) return null;
  const [major, minor] = [m[1], m[2]].map(Number);
  const tooOld =
    major < 22 || (major === 22 && minor < 14) || (major === 23 && minor < 6);
  if (!tooOld) return null;
  return `codemap needs Node >=22.14.0, or >=23.6.0 on Node 23 (found ${version}): its SQLite module crashes on older versions. Upgrade Node or run with Bun.`;
}

/** Throw the one-line version error instead of segfaulting in the loader. */
export function assertSupportedNode(
  version: string = process.versions.node ?? "",
  isBun: boolean = process.versions.bun !== undefined ||
    typeof Bun !== "undefined",
): void {
  const problem = unsupportedNodeMessage(version, isBun);
  if (problem !== null) throw new Error(problem);
}

/** Values accepted by SQLite bindings for bound parameters. */
export type BindValues = (string | number | null)[];

/**
 * Minimal SQLite surface used by Codemap — implemented for `bun:sqlite` and
 * `better-sqlite3` (sync APIs, transactions, PRAGMAs).
 */
export interface CodemapDatabase {
  run(sql: string, params?: BindValues): void;
  query<T>(sql: string): {
    get(...params: unknown[]): T | undefined;
    all(...params: unknown[]): T[];
  };
  /** Returns a function that runs the transaction when invoked (Bun / better-sqlite3 semantics). */
  transaction<T>(fn: () => T): () => T;
  close(): void;
}

interface SqliteInner {
  readonly inTransaction: boolean;
  run(sql: string, params?: BindValues): void;
  query(sql: string): {
    get(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
  };
  transaction<T>(fn: () => T): (() => T) & { immediate: () => T };
  close(): void;
}

/**
 * `better-sqlite3` allows only one statement per `prepare()`; `bun:sqlite` accepts several.
 * On Node we split on `;` — do not put `;` inside `--` line comments in `db.ts` SQL strings.
 */
function runSql(inner: SqliteInner, sql: string, params?: BindValues): void {
  const runStatement = (statement: string, bindings?: BindValues) => {
    const run = () => {
      if (bindings === undefined) inner.run(statement);
      else inner.run(statement, bindings);
    };
    // A transaction may need to restart from its original snapshot. A batch
    // may have already committed earlier statements.
    if (inner.inTransaction || hasMultipleStatements(statement)) {
      run();
    } else {
      retrySqliteBusy("statement execution", run);
    }
  };
  if (params !== undefined && params.length > 0) {
    runStatement(sql, params);
    return;
  }
  if (typeof Bun !== "undefined") {
    runStatement(sql);
    return;
  }
  for (const part of sql.split(";")) {
    const statement = part.trim();
    if (statement) runStatement(statement);
  }
}

/**
 * A read-only open of a WAL-mode index needs its `-wal`/`-shm` sidecars, or a
 * directory it can create them in. On a read-only mount neither holds and
 * SQLite refuses with "attempt to write a readonly database" (Linux builds).
 * With no `-wal` file there are no unmerged writes, and no writer can create
 * one in a directory nobody may write to, so the file is safe to open
 * `immutable`.
 */
function readonlyNeedsImmutable(path: string): boolean {
  if (path === ":memory:" || existsSync(`${path}-wal`)) return false;
  try {
    accessSync(dirname(path), constants.W_OK);
    return false;
  } catch {
    return true;
  }
}

/**
 * The SQLite of macOS, which Bun uses there, can't open a WAL-mode index
 * read-only without its `-wal`/`-shm` sidecars, and Node removes them on
 * close. A short writable connection creates them, and they stay while the
 * read-only one is open.
 */
function withWalSidecars<T>(
  path: string,
  openWritable: () => { query(sql: string): { get(): unknown }; close(): void },
  openReadonly: () => T & {
    query(sql: string): { get(): unknown };
    close(): void;
  },
): T {
  if (process.platform !== "darwin" || existsSync(`${path}-wal`)) {
    return openReadonly();
  }
  const touch = "SELECT 1 FROM sqlite_master LIMIT 1";
  let writer;
  try {
    writer = openWritable();
    writer.query(touch).get();
    const reader = openReadonly();
    try {
      reader.query(touch).get();
      return reader;
    } catch (err) {
      reader.close();
      throw err;
    }
  } catch {
    return openReadonly();
  } finally {
    writer?.close();
  }
}

function openRaw(path: string, readonly: boolean): SqliteInner {
  if (typeof Bun !== "undefined") {
    const { Database, constants: sqlite } = require("bun:sqlite") as {
      Database: new (
        path: string,
        opts?:
          | { create?: boolean; readonly?: boolean; readwrite?: boolean }
          | number,
      ) => SqliteInner & { query(sql: string): { get(): unknown } };
      constants: { SQLITE_OPEN_READONLY: number; SQLITE_OPEN_URI: number };
    };
    if (readonly && readonlyNeedsImmutable(path)) {
      return new Database(
        `${pathToFileURL(path).href}?immutable=1`,
        sqlite.SQLITE_OPEN_READONLY | sqlite.SQLITE_OPEN_URI,
      );
    }
    if (!readonly) return new Database(path, { create: true });
    return withWalSidecars(
      path,
      () => new Database(path, { readwrite: true, create: false }),
      () => new Database(path, { readonly: true }),
    );
  }

  assertSupportedNode();
  type BetterSqlite = typeof import("better-sqlite3");
  const BetterSqlite = require("better-sqlite3") as BetterSqlite;
  const rawDb = new BetterSqlite(path, { readonly });
  const stmtCache = new Map<string, any>();

  function cachedPrepare(sql: string) {
    let stmt = stmtCache.get(sql);
    if (!stmt) {
      stmt = rawDb.prepare(sql);
      stmtCache.set(sql, stmt);
    }
    return stmt;
  }

  return {
    get inTransaction() {
      return rawDb.inTransaction;
    },
    run(sql: string, params?: BindValues) {
      const stmt = cachedPrepare(sql);
      if (params !== undefined && params.length > 0) {
        stmt.run(...params);
      } else {
        stmt.run();
      }
    },
    query(sql: string) {
      const stmt = cachedPrepare(sql);
      return {
        get(...params: unknown[]) {
          return stmt.get(...params);
        },
        all(...params: unknown[]) {
          return stmt.all(...params);
        },
      };
    },
    transaction<T>(fn: () => T) {
      return rawDb.transaction(fn);
    },
    close() {
      stmtCache.clear();
      rawDb.close();
    },
  };
}

const inJoinedTransaction = new WeakSet<CodemapDatabase>();

/**
 * Start a transaction that every {@link CodemapDatabase.transaction} joins
 * until {@link endJoinedTransaction}. A savepoint for each would make SQLite
 * walk its whole in-memory savepoint journal after every statement, which
 * turned a 45 s rebuild over an existing index into several minutes. An inner
 * failure therefore undoes nothing by itself: the caller must roll back.
 */
export function beginJoinedTransaction(db: CodemapDatabase): void {
  db.run("BEGIN IMMEDIATE");
  inJoinedTransaction.add(db);
}

export function endJoinedTransaction(
  db: CodemapDatabase,
  outcome: "COMMIT" | "ROLLBACK",
): void {
  if (!inJoinedTransaction.has(db)) return;
  // A COMMIT that fails, for example on a full disk, leaves the transaction
  // open: keep the mark, so that the caller can still roll back.
  if (outcome === "ROLLBACK") inJoinedTransaction.delete(db);
  db.run(outcome);
  inJoinedTransaction.delete(db);
}

function wrap(inner: SqliteInner, readonly: boolean): CodemapDatabase {
  function read<T>(operation: () => T): T {
    return readonly && !inner.inTransaction
      ? retrySqliteBusy("read-only query", operation)
      : operation();
  }

  const db: CodemapDatabase = {
    run(sql: string, params?: BindValues) {
      runSql(inner, sql, params);
    },
    query<T>(sql: string) {
      const stmt = read(() => inner.query(sql));
      return {
        get(...params: unknown[]) {
          return read(() => stmt.get(...params) as T | undefined);
        },
        all(...params: unknown[]) {
          return read(() => stmt.all(...params) as T[]);
        },
      };
    },
    transaction<T>(fn: () => T): () => T {
      if (readonly) return inner.transaction(fn);

      let entered = false;
      const transaction = inner.transaction(() => {
        entered = true;
        return fn();
      });
      return () => {
        if (inJoinedTransaction.has(db)) return fn();
        if (inner.inTransaction) return transaction();
        entered = false;
        return retrySqliteBusy("BEGIN IMMEDIATE", transaction.immediate, {
          canRetry: () => !entered,
        });
      };
    },
    close() {
      inner.close();
    },
  };
  return db;
}

export function openCodemapDatabase(
  path?: string,
  readonly = false,
): CodemapDatabase {
  const p = path ?? getDatabasePath();
  // Auto-create parent dir — <state-dir> may not exist on first run.
  if (!readonly && p !== ":memory:") mkdirSync(dirname(p), { recursive: true });
  const inner = openRaw(p, readonly);
  const db = wrap(inner, readonly);

  try {
    // Absorbs WAL-checkpoint / parallel-recipe-recency-writer collisions
    // without user-perceptible latency under no-contention.
    inner.run("PRAGMA busy_timeout = 100");
    if (!readonly) {
      db.run("PRAGMA journal_mode = WAL");
      db.run("PRAGMA synchronous = NORMAL");
    }
    db.run("PRAGMA foreign_keys = ON");
    db.run("PRAGMA case_sensitive_like = ON");
    db.run("PRAGMA temp_store = MEMORY");
    db.run("PRAGMA mmap_size = 268435456");
    db.run("PRAGMA cache_size = -16384");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
