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

let tail: Promise<unknown> = Promise.resolve();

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
  tail = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

export function isEphemeralOperationPending(): boolean {
  return pending > 0;
}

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

export function ensureEphemeralIndex(): Promise<IndexResult | null> {
  return runExclusive(ensureEphemeralIndexInOperation);
}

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
  clearEphemeralIndexBuilt(db);
  const result = await runCodemapIndex(db, { ...options, mode });
  if (mode !== "files" || wasBuilt) markEphemeralIndexBuilt(db);
  return result;
}

export async function runEphemeralIndex(
  options: RunIndexOptions,
): Promise<IndexResult> {
  assertEphemeralMode("runEphemeralIndex");
  return runExclusive(() => runEphemeralIndexInOperation(options));
}

function closeOnce(): Promise<void> {
  const failure = closeEphemeralDatabase();
  return failure === null ? Promise.resolve() : Promise.reject(failure);
}

export function closeEphemeral(): Promise<void> {
  if (!isEphemeralMode()) return Promise.resolve();
  return isEphemeralOperationPending() ? runExclusive(closeOnce) : closeOnce();
}
