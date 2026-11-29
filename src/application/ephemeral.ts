import type { ResolvedCodemapConfig } from "../config";
import { getEphemeralDatabase } from "../db";
import { getCodemapConfig, isEphemeralMode } from "../runtime";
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
 * The database lives for one config in the process. `closeEphemeralDatabase()`
 * (from `src/db.ts`) discards it; the CLI calls it when the run ends.
 */

/** Config whose memory index is already built, so repeat queries don't reindex. */
let indexedConfig: ResolvedCodemapConfig | null = null;

/** True when the current ephemeral config already has its in-memory index. */
export function isEphemeralIndexBuilt(): boolean {
  return (
    isEphemeralMode() &&
    indexedConfig !== null &&
    indexedConfig === getCodemapConfig()
  );
}

/**
 * Index the project into the process in-memory database (once per config).
 *
 * Uses the same `runCodemapIndex` pipeline as a persist run — same schema, FTS
 * toggle, churn ingest, boundary/rule reconciliation, coverage — so recipe rows
 * match a normal run. A full rebuild is always used: there is no previous
 * in-memory state to diff against, and the persistent index is never read.
 *
 * @returns The index result the first time, `null` when it was already built.
 */
export async function ensureEphemeralIndex(): Promise<IndexResult | null> {
  if (!isEphemeralMode()) {
    throw new Error(
      "Codemap: ensureEphemeralIndex() requires ephemeral mode — pass --ephemeral or createCodemap({ ephemeral: true })",
    );
  }
  const config = getCodemapConfig();
  if (indexedConfig === config) return null;
  const db: CodemapDatabase = getEphemeralDatabase();
  // Always quiet: index progress goes to stdout, which would corrupt `--json`
  // rows. The CLI prints its own one-line report on stderr.
  const result = await runCodemapIndex(db, { mode: "full", quiet: true });
  indexedConfig = config;
  return result;
}

/** Forget the "already built" marker (a new config does this implicitly). */
export function resetEphemeralIndexState(): void {
  indexedConfig = null;
}
