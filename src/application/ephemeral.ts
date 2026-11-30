import {
  clearEphemeralIndexBuilt,
  getEphemeralDatabase,
  getEphemeralIndexBuild,
  isEphemeralIndexBuilt as isHandleIndexBuilt,
  markEphemeralIndexBuilt,
  setEphemeralIndexBuild,
} from "../db";
import { isEphemeralMode } from "../runtime";
import type { CodemapDatabase } from "../sqlite-db";
import { runCodemapIndex } from "./run-index";
import type { IndexMode, RunIndexOptions } from "./run-index";
import type { IndexResult } from "./types";

/**
 * Ephemeral mode (`codemap query --ephemeral`, `createCodemap({ ephemeral: true })`):
 * the same schema, recipes and index pipeline, run against SQLite's anonymous
 * in-memory database. Nothing under `<state-dir>` is opened, created, or written —
 * no `index.db`, no WAL/SHM sidecars, no `index.lock`, no `errors.log`, no
 * `.gitignore` / `config.json` reconciliation, no baselines, no recipe recency.
 * See [`docs/architecture.md` § Ephemeral runs](../../docs/architecture.md#ephemeral-runs).
 *
 * The database lives for one config in the process, and the "index is built"
 * state lives on that handle (`src/db.ts`), never apart from it:
 * `closeEphemeralDatabase()` (from `src/db.ts`) discards both, so the CLI's
 * end-of-run close, `Codemap#close()`, and a test reset always leave the next
 * caller with a database it must build again.
 *
 * Every run against that one handle — the first-use build behind
 * `queryAsync()`, and an explicit `index()` — goes through
 * {@link publishEphemeralBuild}, so two runs never mutate the same in-memory
 * database at once and neither can certify the other's partial rows.
 */

/** True when the current ephemeral handle already holds a built index. */
export function isEphemeralIndexBuilt(): boolean {
  return isEphemeralMode() && isHandleIndexBuilt();
}

/**
 * Make `build` the handle's in-flight run: wait for whatever is already
 * running, then publish this run so later callers share it instead of starting
 * a second index over the same in-memory database.
 *
 * A previous run's rejection does not block this one — a failed build leaves
 * the handle unbuilt, and the caller that arrived next is the one that rebuilds.
 */
async function publishEphemeralBuild<T>(
  db: CodemapDatabase,
  build: () => Promise<T>,
): Promise<T> {
  const previous = getEphemeralIndexBuild<unknown>(db);
  // Nothing about this run — not even its first statement — may happen before
  // the handle advertises it, or a caller arriving in the same tick would start
  // a second build. `Promise.resolve().then(...)` defers the body one microtask.
  const run =
    previous === null
      ? Promise.resolve().then(build)
      : previous.then(build, build);
  setEphemeralIndexBuild(db, run);
  try {
    return await run;
  } finally {
    // Only retract our own publication, never a run published after ours.
    if (getEphemeralIndexBuild<unknown>(db) === run) {
      setEphemeralIndexBuild(db, null);
    }
  }
}

/**
 * Index the project into the process in-memory database (once per handle).
 *
 * Uses the same `runCodemapIndex` pipeline as a persist run — same schema, FTS
 * toggle, churn ingest, boundary/rule reconciliation, coverage — so recipe rows
 * match a normal run. A full rebuild is always used: there is no previous
 * in-memory state to diff against, and the persistent index is never read.
 *
 * Concurrent first callers share one build: the in-flight run is published on
 * the handle before the first statement, so a second caller waits for it instead
 * of rebuilding (a second full index would `dropAll` under the first reader).
 *
 * @returns The index result for the caller that ran the build, `null` when the
 * index was already built or another caller's build supplied it.
 */
export async function ensureEphemeralIndex(): Promise<IndexResult | null> {
  if (!isEphemeralMode()) {
    throw new Error(
      "Codemap: ensureEphemeralIndex() requires ephemeral mode — pass --ephemeral or createCodemap({ ephemeral: true })",
    );
  }
  const db: CodemapDatabase = getEphemeralDatabase();
  if (isHandleIndexBuilt()) return null;
  const inFlight = getEphemeralIndexBuild<unknown>(db);
  if (inFlight !== null) {
    // Wait for the run already in flight (the first caller's build, or an
    // explicit `index()`). If it failed the handle is still unbuilt, so this
    // caller indexes below rather than answering from a half-written database.
    try {
      await inFlight;
    } catch {
      // Its rejection belongs to its own caller.
    }
    if (isHandleIndexBuilt()) return null;
  }
  // Always quiet: index progress goes to stdout, which would corrupt `--json`
  // rows. The CLI prints its own one-line report on stderr.
  return publishEphemeralBuild(db, async () => {
    clearEphemeralIndexBuilt(db);
    const result = await runCodemapIndex(db, { mode: "full", quiet: true });
    markEphemeralIndexBuilt(db);
    return result;
  });
}

/**
 * Run an explicit `index()` against the process in-memory database, serialized
 * with every other run on that handle and holding the same build marker rules
 * as {@link ensureEphemeralIndex}: the marker is cleared before the first
 * mutation and set again only when the run completes.
 *
 * An incremental or targeted (`files`) run diffs against rows already in the
 * handle. A handle with no complete index has none to diff against, so such a
 * run is upgraded to a full build — otherwise it would produce a partial index
 * and the handle would then certify it as built.
 *
 * @param options - See `RunIndexOptions`; `ephemeral` is ignored here.
 */
export async function runEphemeralIndex(
  options: RunIndexOptions,
): Promise<IndexResult> {
  if (!isEphemeralMode()) {
    throw new Error(
      "Codemap: runEphemeralIndex() requires ephemeral mode — pass --ephemeral or createCodemap({ ephemeral: true })",
    );
  }
  const db: CodemapDatabase = getEphemeralDatabase();
  const wasBuilt = isHandleIndexBuilt();
  const mode: IndexMode =
    wasBuilt || options.mode === "full"
      ? (options.mode ?? "incremental")
      : "full";
  return publishEphemeralBuild(db, async () => {
    // The handle stops certifying itself the moment the run mutates it, and a
    // failed rebuild must not leave partial rows marked built.
    clearEphemeralIndexBuilt(db);
    const result = await runCodemapIndex(db, { ...options, mode });
    // A targeted run never certifies a whole index on a handle that had none;
    // on a built handle it refreshes part of an index that is still complete.
    if (mode !== "files" || wasBuilt) markEphemeralIndexBuilt(db);
    return result;
  });
}
