import {
  getEphemeralDatabase,
  getEphemeralIndexBuild,
  isEphemeralIndexBuilt as isHandleIndexBuilt,
  markEphemeralIndexBuilt,
  setEphemeralIndexBuild,
} from "../db";
import { isEphemeralMode } from "../runtime";
import type { CodemapDatabase } from "../sqlite-db";
import { runCodemapIndex } from "./run-index";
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
 */

/** True when the current ephemeral handle already holds a built index. */
export function isEphemeralIndexBuilt(): boolean {
  return isEphemeralMode() && isHandleIndexBuilt();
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
 * the handle before the first `await`, so a second caller waits for it instead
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
  const inFlight = getEphemeralIndexBuild<IndexResult | null>(db);
  if (inFlight !== null) {
    await inFlight;
    return null;
  }
  // Always quiet: index progress goes to stdout, which would corrupt `--json`
  // rows. The CLI prints its own one-line report on stderr.
  const build = runCodemapIndex(db, { mode: "full", quiet: true });
  setEphemeralIndexBuild(db, build);
  try {
    const result = await build;
    markEphemeralIndexBuilt(db);
    return result;
  } finally {
    setEphemeralIndexBuild(db, null);
  }
}
