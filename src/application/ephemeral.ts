import {
  clearEphemeralIndexBuilt,
  closeEphemeralDatabase,
  EPHEMERAL_NOT_BUILT_MESSAGE,
  getEphemeralDatabase,
  isEphemeralIndexBuilt,
  markEphemeralIndexBuilt,
  peekEphemeralDatabase,
} from "../db";
import { isEphemeralMode } from "../runtime";
import { runCodemapIndex } from "./run-index";
import type { IndexMode, RunIndexOptions } from "./run-index";
import { applyScopedIndex } from "./scoped-index";
import type { PreparedQueryScope, ScopedIndexRun } from "./scoped-index";
import type { IndexResult } from "./types";

/**
 * Ephemeral mode (`codemap query --ephemeral`, `createCodemap({ ephemeral: true })`):
 * the same schema, recipes and index pipeline, run against SQLite's anonymous
 * in-memory database. Nothing under `<state-dir>` is opened, created, or written —
 * no `index.db`, no WAL/SHM sidecars, no `index.lock`, no `errors.log`, no
 * `.gitignore` / `config.json` reconciliation, no baselines, no recipe recency,
 * no audit cache (`introduced`-scoped gates and `audit --base` are refused).
 * See [`docs/architecture.md` § Ephemeral runs](../../docs/architecture.md#ephemeral-runs).
 *
 * There is one in-memory database per process, and **one operation at a time**
 * against it. Every entry point — `Codemap#queryAsync`, `#index`, `#gate`,
 * `#close`, the first-use build, and the CLI's `query --ephemeral` run — goes
 * through {@link runExclusive}, so no read can observe a half-written index and
 * no two runs can `dropAll` under each other. That serialization is the whole
 * concurrency model: no in-flight bookkeeping, no per-caller re-checks.
 *
 * The "index is built" flag lives on the handle (`src/db.ts`), never apart from
 * it: `closeEphemeralDatabase()` discards both. A run clears the flag before
 * its first statement and sets it only after the run succeeds, so the flag is
 * also the mid-rebuild guard the synchronous read paths use.
 */

/**
 * Tail of the process-wide ephemeral operation chain.
 *
 * Every task starts in call order and runs alone: the chain never resolves a
 * later task before an earlier one settles, and a rejected task does not break
 * the chain for the ones behind it.
 */
let tail: Promise<unknown> = Promise.resolve();

/** Tasks queued or running; a synchronous read cannot join the chain. */
let pending = 0;

/**
 * Run `fn` alone, after every ephemeral operation queued before it.
 *
 * `fn` must not call another queued entry point ({@link ensureEphemeralIndex},
 * {@link runEphemeralIndex}, {@link closeEphemeral}): it would wait for
 * itself. The `*InOperation` helpers are the ones to call from inside a task.
 */
export function runExclusive<T>(fn: () => Promise<T> | T): Promise<T> {
  pending += 1;
  const run = tail.then(async () => {
    try {
      return await fn();
    } finally {
      pending -= 1;
    }
  });
  // The chain continues past a rejection: the next task belongs to its own
  // caller, which must not inherit this one's failure.
  tail = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/** True when an ephemeral operation is queued or running. */
export function isEphemeralOperationPending(): boolean {
  return pending > 0;
}

/**
 * Refusal for a synchronous read that cannot wait for the queue: the handle
 * must already hold a complete index and have no operation queued behind it.
 */
export function assertEphemeralReadable(): void {
  if (isEphemeralIndexBuilt() && !isEphemeralOperationPending()) return;
  throw new Error(EPHEMERAL_NOT_BUILT_MESSAGE);
}

function assertEphemeralMode(entry: string): void {
  if (isEphemeralMode()) return;
  throw new Error(
    `Codemap: ${entry}() requires ephemeral mode — pass --ephemeral or createCodemap({ ephemeral: true })`,
  );
}

/**
 * Build the index into the current handle when it holds none. Call inside
 * {@link runExclusive}.
 *
 * Always a full rebuild: there is no previous in-memory state to diff against,
 * and the persistent index is never read. Always quiet: index progress goes to
 * stdout, which would corrupt `--json` rows — the CLI prints its own one-line
 * report on stderr.
 *
 * @returns The index result for the caller that ran the build, `null` when the
 * handle was already built.
 */
export async function ensureEphemeralIndexInOperation(): Promise<IndexResult | null> {
  assertEphemeralMode("ensureEphemeralIndex");
  if (isEphemeralIndexBuilt()) return null;
  const db = getEphemeralDatabase();
  const result = await runCodemapIndex(db, { mode: "full", quiet: true });
  markEphemeralIndexBuilt(db);
  return result;
}

/**
 * Answer one recipe run from an in-memory index of only the files it needs.
 * Call inside {@link runExclusive}.
 *
 * `read` is synchronous and the handle is closed before this resolves, so no
 * other operation can take the partial index for a complete one.
 *
 * @returns `false`, without calling `read`, when the run needs the full index
 * or a handle is already open.
 */
export async function runScopedEphemeralInOperation(
  scope: PreparedQueryScope,
  read: (run: ScopedIndexRun) => void,
): Promise<boolean> {
  assertEphemeralMode("runScopedEphemeral");
  if (peekEphemeralDatabase() !== null) return false;
  try {
    const run = await applyScopedIndex(scope);
    if (run === undefined) return false;
    markEphemeralIndexBuilt(getEphemeralDatabase());
    read(run);
    return true;
  } finally {
    closeEphemeralDatabase();
  }
}

/**
 * Index the project into the process in-memory database (once per handle),
 * queued behind any ephemeral operation already running.
 *
 * @returns The index result for the caller that ran the build, `null` when the
 * index was already built.
 */
export function ensureEphemeralIndex(): Promise<IndexResult | null> {
  return runExclusive(ensureEphemeralIndexInOperation);
}

/**
 * Run an explicit `index()` against the process in-memory database. Call inside
 * {@link runExclusive}.
 *
 * An incremental or targeted (`files`) run diffs against rows already in the
 * handle. A handle with no complete index has none to diff against, so such a
 * run is upgraded to a full build — otherwise it would produce a partial index
 * and the handle would then certify it. The mode is chosen here, once any
 * preceding run has settled, so the upgrade reflects the handle as this run
 * finds it.
 *
 * @param options - See `RunIndexOptions`; `ephemeral` is ignored here.
 */
export async function runEphemeralIndexInOperation(
  options: RunIndexOptions,
): Promise<IndexResult> {
  assertEphemeralMode("runEphemeralIndex");
  const db = getEphemeralDatabase();
  const wasBuilt = isEphemeralIndexBuilt();
  const mode: IndexMode =
    wasBuilt || options.mode === "full"
      ? (options.mode ?? "incremental")
      : "full";
  // This run mutates the handle: it stops certifying the rows it is rewriting
  // until it completes, and a failed run leaves the marker cleared so the next
  // reader rebuilds instead of trusting partial rows.
  clearEphemeralIndexBuilt(db);
  const result = await runCodemapIndex(db, { ...options, mode });
  // A targeted run never certifies a whole index on a handle that had none;
  // on a built handle it refreshes part of an index that is still complete.
  if (mode !== "files" || wasBuilt) markEphemeralIndexBuilt(db);
  return result;
}

/**
 * Explicit `index()` against the in-memory database, queued behind any
 * ephemeral operation already running.
 *
 * @param options - See `RunIndexOptions`; `ephemeral` is ignored here.
 */
export async function runEphemeralIndex(
  options: RunIndexOptions,
): Promise<IndexResult> {
  assertEphemeralMode("runEphemeralIndex");
  return runExclusive(() => runEphemeralIndexInOperation(options));
}

/**
 * Close the handle once, turning a failed close into a rejection: the handle is
 * forgotten either way, and this is where a caller that can report it does.
 */
function closeOnce(): Promise<void> {
  const failure = closeEphemeralDatabase();
  return failure === null ? Promise.resolve() : Promise.reject(failure);
}

/**
 * Discard the process in-memory database: the next operation rebuilds.
 *
 * Queued behind any operation in flight — a `close()` issued after `index()`
 * lands once that run has finished, instead of pulling the connection out from
 * under it — and immediate when nothing is running, so a synchronous query
 * after `close()` reports the missing build.
 *
 * @returns The queued close, so a caller can report its failure
 * (`Codemap#closeAsync()`) instead of dropping it.
 */
export function closeEphemeral(): Promise<void> {
  if (!isEphemeralMode()) return Promise.resolve();
  return isEphemeralOperationPending() ? runExclusive(closeOnce) : closeOnce();
}
