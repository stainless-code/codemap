import { resolve } from "node:path";

import { closeDb, openDb } from "../db";
import type { CodemapDatabase } from "../db";
import { getRecipeRecencyEnabled, isEphemeralMode } from "../runtime";
import { resolveStateDir } from "./state-dir";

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

function closeQuietly(db: CodemapDatabase, opts?: { readonly: boolean }): void {
  try {
    closeDb(db, opts);
  } catch {}
}

export function tryRecordRecipeRun(
  recipeId: string,
  opts?: { quiet?: boolean; _openDb?: () => CodemapDatabase },
): void {
  try {
    if (!getRecipeRecencyEnabled()) return;
  } catch {
    return;
  }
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
    if (db !== undefined) closeQuietly(db);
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
    map = undefined;
  } finally {
    if (db !== undefined) closeQuietly(db, { readonly: true });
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
