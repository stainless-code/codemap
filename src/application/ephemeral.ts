import {
  clearEphemeralIndexBuilt,
  getEphemeralDatabase,
  getEphemeralIndexBuild,
  isEphemeralIndexBuilt as isHandleIndexBuilt,
  isEphemeralIndexCertified,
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
 * `.gitignore` / `config.json` reconciliation, no baselines, no recipe recency,
 * no audit cache (base-scoped gates and `audit --base` are refused).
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
 * Make `start` the handle's in-flight run: wait for whatever is already
 * running, then let this run begin. Later callers share it instead of starting
 * a second index over the same in-memory database.
 *
 * The run is published before its first statement, so a caller arriving in the
 * same tick sees the in-flight run. It clears the built marker as its own first
 * action — never the publishing caller — and receives the marker's value from
 * that moment, so it can choose a build mode against the state the handle is
 * actually in once any preceding run has settled.
 *
 * A previous run's rejection does not block this one — a failed build leaves
 * the handle unbuilt, and the caller that arrived next is the one that rebuilds.
 */
async function publishEphemeralBuild<T>(
  db: CodemapDatabase,
  start: (wasBuilt: boolean) => Promise<T>,
): Promise<T> {
  const previous = getEphemeralIndexBuild<unknown>(db);
  const run = (
    previous === null
      ? Promise.resolve()
      : previous.then(
          () => undefined,
          () => undefined,
        )
  ).then(() => {
    const wasBuilt = isEphemeralIndexCertified(db);
    // The handle stops certifying itself the moment its run begins: a failed
    // rebuild must not leave partial rows marked built.
    clearEphemeralIndexBuilt(db);
    return start(wasBuilt);
  });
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
  for (;;) {
    const db: CodemapDatabase = getEphemeralDatabase();
    if (isEphemeralIndexBuilt()) return null;
    const inFlight = getEphemeralIndexBuild<unknown>(db);
    if (inFlight === null) {
      // Always quiet: index progress goes to stdout, which would corrupt
      // `--json` rows. The CLI prints its own one-line report on stderr.
      return publishEphemeralBuild(db, async () => {
        const result = await runCodemapIndex(db, { mode: "full", quiet: true });
        markEphemeralIndexBuilt(db);
        return result;
      });
    }
    // Wait for the run already in flight (the first caller's build, or an
    // explicit `index()`). If it failed the handle is still unbuilt, so this
    // caller indexes below rather than answering from a half-written database.
    try {
      await inFlight;
    } catch {
      // Its rejection belongs to its own caller.
    }
    // Re-check the handle: a re-init while we waited replaces it, and this
    // caller must answer from the handle it now owns — not certify the one it
    // waited for and hand its rows to a database it no longer holds.
    if (getEphemeralDatabase() !== db) continue;
    if (isEphemeralIndexBuilt()) return null;
  }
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
 * and the handle would then certify it. The mode is chosen once any preceding
 * run has settled, so the upgrade reflects the handle at the moment this run
 * touches it.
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
  return publishEphemeralBuild(db, async (wasBuilt) => {
    const mode: IndexMode =
      wasBuilt || options.mode === "full"
        ? (options.mode ?? "incremental")
        : "full";
    const result = await runCodemapIndex(db, { ...options, mode });
    // A targeted run never certifies a whole index on a handle that had none;
    // on a built handle it refreshes part of an index that is still complete.
    if (mode !== "files" || wasBuilt) markEphemeralIndexBuilt(db);
    return result;
  });
}
