import { resolve } from "node:path";

import { closeDb, openDb } from "../db";
import type { CodemapDatabase } from "../db";
import { getRecipeRecencyEnabled, isEphemeralMode } from "../runtime";
import { resolveStateDir } from "./state-dir";

// Write-path imports (`tryRecordRecipeRun` / `recordRecipeRun`) are restricted to
// `tool-handlers.ts` + `cli/cmd-query.ts` + `cli/cmd-affected.ts`. Re-runnable forbidden-edge query lives at
// [`docs/architecture.md` § Boundary verification](../../docs/architecture.md#boundary-verification--recipe_recency-write-path).
export interface RecipeRecencyRow {
  recipe_id: string;
  last_run_at: number;
  run_count: number;
}

export const RECENCY_WINDOW_MS = 90 * 24 * 60 * 60 * 1000;

interface RecordRunOpts {
  db: CodemapDatabase;
  recipeId: string;
  now?: number;
}

// Prune lives on the write path so catalog reads stay side-effect free.
export function recordRecipeRun(opts: RecordRunOpts): void {
  const { db, recipeId } = opts;
  const now = opts.now ?? Date.now();
  const tx = db.transaction(() => {
    db.run("DELETE FROM recipe_recency WHERE last_run_at < ?", [
      now - RECENCY_WINDOW_MS,
    ]);
    db.run(
      `INSERT INTO recipe_recency (recipe_id, last_run_at, run_count)
       VALUES (?, ?, 1)
       ON CONFLICT(recipe_id) DO UPDATE SET
         last_run_at = excluded.last_run_at,
         run_count   = recipe_recency.run_count + 1`,
      [recipeId, now],
    );
  });
  tx();
}

// Opens its own DB because `executeQuery` runs with `PRAGMA query_only = 1` and
// can't double as the writer. Swallows every error — recency-write failures NEVER
// block the recipe response. Caller contract: only call AFTER recipe execution returns successfully.
export function tryRecordRecipeRun(
  recipeId: string,
  opts?: { quiet?: boolean; _openDb?: () => CodemapDatabase },
): void {
  // Bail on uninitialised-runtime (the toggle-getter throws).
  try {
    if (!getRecipeRecencyEnabled()) return;
  } catch {
    return;
  }
  // Ephemeral runs discard their database, so a recency row would be written into
  // a memory table nobody can read again.
  if (isEphemeralMode()) return;
  let db: CodemapDatabase | undefined;
  try {
    db = (opts?._openDb ?? openDb)();
    recordRecipeRun({ db, recipeId });
  } catch (err) {
    if (!opts?.quiet) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[recency] write failed: ${msg}`);
    }
  } finally {
    if (db !== undefined) {
      try {
        closeDb(db);
      } catch {
        // Already in error path; nothing useful to do.
      }
    }
  }
}

interface PruneOpts {
  db: CodemapDatabase;
  cutoffMs: number;
}

export function pruneRecipeRecency(opts: PruneOpts): void {
  const { db, cutoffMs } = opts;
  db.run("DELETE FROM recipe_recency WHERE last_run_at < ?", [cutoffMs]);
}

interface LoadOpts {
  db: CodemapDatabase;
  now?: number;
}

export function loadRecipeRecency(
  opts: LoadOpts,
): Map<string, { last_run_at: number; run_count: number }> {
  const { db } = opts;
  const now = opts.now ?? Date.now();
  const cutoff = now - RECENCY_WINDOW_MS;
  const rows = db
    .query<RecipeRecencyRow>(
      "SELECT recipe_id, last_run_at, run_count FROM recipe_recency WHERE last_run_at >= ?",
    )
    .all(cutoff);
  const map = new Map<string, { last_run_at: number; run_count: number }>();
  for (const row of rows) {
    map.set(row.recipe_id, {
      last_run_at: row.last_run_at,
      run_count: row.run_count,
    });
  }
  return map;
}

export interface RecipeRecencyFields {
  last_run_at: number | null;
  run_count: number;
}

// Resolve without mutating the runtime singleton — `recipes --json` runs before
// `initCodemap()` and must stay zero-side-effect.
export function resolveRecencyDbPath(opts: {
  root: string;
  stateDir: string | undefined;
}): string {
  const dir = resolveStateDir({
    root: opts.root,
    cliFlag: opts.stateDir,
    env: process.env.CODEMAP_STATE_DIR,
  });
  return resolve(dir, "index.db");
}

// Live every call — caching at this layer would freeze recency at first-read for
// the lifetime of `codemap mcp` / `codemap serve`.
export function enrichWithRecency<T extends { id: string }>(
  entries: ReadonlyArray<T>,
  opts?: { openDb?: () => CodemapDatabase },
): Array<T & RecipeRecencyFields> {
  let map: Map<string, { last_run_at: number; run_count: number }> | undefined;
  let db: CodemapDatabase | undefined;
  try {
    db = (opts?.openDb ?? openDb)();
    map = loadRecipeRecency({ db });
  } catch {
    // Recency errors NEVER block the catalog.
    map = undefined;
  } finally {
    if (db !== undefined) {
      try {
        closeDb(db, { readonly: true });
      } catch {
        // Already in error path; nothing useful to do.
      }
    }
  }
  return entries.map((entry) => {
    const hit = map?.get(entry.id);
    return {
      ...entry,
      last_run_at: hit?.last_run_at ?? null,
      run_count: hit?.run_count ?? 0,
    };
  });
}
