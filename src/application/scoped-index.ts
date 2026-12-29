import { existsSync, statSync } from "node:fs";
import { join } from "node:path";

import { getEphemeralDatabase } from "../db";
import { getCodemapConfig, getDatabasePath, isEphemeralMode } from "../runtime";
import { openCodemapDatabase } from "../sqlite-db";
import type { CodemapDatabase } from "../sqlite-db";
import { scannedGraph } from "./import-scan";
import { hasIndexTables, readIndexCoverage } from "./index-coverage";
import type { IndexCoverage } from "./index-coverage";
import { collectFiles, runtimeIndexContext } from "./index-engine";
import { withCompleteIndex } from "./index-guard";
import type { ImportGraph } from "./package-fallback";
import { FILE_LIST_SEPARATOR, buildQueryPlan } from "./query-planner";
import type { QueryPlan } from "./query-planner";
import type { RecipeParamValues } from "./recipe-params";
import { FILE_ANCHOR_PARAMS, SYMBOL_ANCHOR_PARAMS } from "./recipes-loader";
import type { RecipeAnchor, RecipePlanHints } from "./recipes-loader";
import {
  runExclusiveIndexOperation,
  runScopedIndexFilesLocked,
} from "./run-index";
import { canStartFromWorktree } from "./worktree-index";

export interface PreparedQueryScope {
  anchor: RecipeAnchor;
  params?: RecipeParamValues | undefined;
  sql?: string | undefined;
  plan?: RecipePlanHints | undefined;
  /** Every row comes from one file whose text contains the anchored name. */
  mentionsOnly?: boolean | undefined;
  scannedGraph?: ImportGraph | undefined;
}

/** A partial index never holds churn, so a recipe that reads it needs the full one. */
export function scopeCanBePartial(scope: PreparedQueryScope): boolean {
  return (
    (scope.anchor === "file" || scope.mentionsOnly === true) &&
    !readsChurn(scope)
  );
}

/**
 * Whether a run may read `file_churn`, or `meta`, which says what the churn was
 * made of. Without its SQL nobody knows.
 */
export function readsChurn({ sql }: { sql?: string | undefined }): boolean {
  return sql === undefined || /churn|\bmeta\b/i.test(sql);
}

export interface ScopedIndexRun {
  plan: QueryPlan;
  files: number;
  elapsed_ms: number;
  coverage: IndexCoverage;
  mode: "scoped" | "full";
}

export function runScopedIndexQuery<T>(
  scope: PreparedQueryScope,
  read: (run: ScopedIndexRun) => T | Promise<T>,
  assertWaiting: () => void = () => {},
): Promise<{ read: T } | undefined> {
  return runExclusiveIndexOperation(async () => {
    assertWaiting();
    const run = await applyScopedIndex(scope);
    if (run === undefined) return undefined;
    return {
      read: await withCompleteIndex("This scoped run", () => read(run), {
        allowPartial: true,
      }),
    };
  });
}

/** Callers hold the queue slot and the index lock; an in-memory run holds the ephemeral operation queue instead. */
export async function applyScopedIndex(
  scope: PreparedQueryScope,
): Promise<ScopedIndexRun | undefined> {
  if (!scopeCanBePartial(scope)) return undefined;
  const config = getCodemapConfig();
  const databasePath = getDatabasePath();
  if (!scopedIndexApplies(databasePath)) return undefined;
  if (!isEphemeralMode() && canStartFromWorktree(config)) return undefined;
  const includedFiles = collectFiles(runtimeIndexContext());
  const plan = buildQueryPlan({
    anchor: scope.anchor,
    params: scope.params,
    sql: scope.sql,
    plan: scope.plan,
    mentionsOnly: scope.mentionsOnly,
    includedFiles,
    databasePath,
    autoIndex: config.autoIndex,
  });
  if (plan.mode !== "scoped") return undefined;
  scope.scannedGraph =
    plan.specifiers && scannedGraph(config.root, plan.specifiers);
  const emptyWriteWouldKeepPersistedRows =
    plan.files.length === 0 && scope.anchor === "file" && !isEphemeralMode();
  if (emptyWriteWouldKeepPersistedRows) return undefined;
  if (plan.index === "unreadable-index") return undefined;

  const anchors = scopeAnchorValues(scope);
  const stale =
    scope.anchor === "file"
      ? staleImporterFiles(databasePath, plan.files, anchors)
      : heldFiles(databasePath, plan.files);
  const included = new Set(includedFiles);
  if (
    scope.anchor === "symbol" &&
    stale.some(
      (file) => !included.has(file) && existsSync(join(config.root, file)),
    )
  ) {
    // A targeted run can refresh or delete a file's rows, but not drop the rows of a file that still exists and has left the include set.
    return undefined;
  }
  const files = [...plan.files, ...stale];
  const started = performance.now();
  const result = await runScopedIndexFilesLocked({
    files,
    anchors,
    includeSetFiles: includedFiles.length,
    quiet: true,
  });
  return {
    plan,
    files: result.mode === "full" ? result.indexed : files.length,
    elapsed_ms: Math.round(performance.now() - started),
    coverage: isEphemeralMode()
      ? readIndexCoverage(getEphemeralDatabase())
      : readCoverageAt(databasePath),
    mode: result.mode === "full" ? "full" : "scoped",
  };
}

function staleImporterFiles(
  databasePath: string,
  planned: readonly string[],
  anchors: readonly string[],
): string[] {
  const targets = [...new Set([...anchors, ...planned])];
  if (targets.length === 0 || !existsSync(databasePath)) return [];
  const plannedSet = new Set(planned);
  const stale = new Set<string>();
  let db: CodemapDatabase;
  try {
    db = openCodemapDatabase(databasePath, true);
  } catch {
    return [];
  }
  try {
    const CHUNK = 500;
    for (let i = 0; i < targets.length; i += CHUNK) {
      const batch = targets.slice(i, i + CHUNK);
      const placeholders = batch.map(() => "?").join(", ");
      for (const row of db
        .query<{ from_path: string }>(
          `SELECT from_path FROM dependencies WHERE to_path IN (${placeholders})
           UNION SELECT file_path FROM dynamic_imports WHERE resolved_path IN (${placeholders})`,
        )
        .all(...batch, ...batch)) {
        if (plannedSet.has(row.from_path)) continue;
        stale.add(row.from_path);
      }
    }
  } catch {
    return [];
  } finally {
    db.close();
  }
  return [...stale];
}

/** One of them may have mentioned the name when it was indexed and changed since, so all are checked again. */
function heldFiles(databasePath: string, planned: readonly string[]): string[] {
  if (!existsSync(databasePath)) return [];
  const db = openCodemapDatabase(databasePath, true);
  try {
    if (!hasFilePlanTables(db)) return [];
    const plannedSet = new Set(planned);
    return db
      .query<{ path: string }>("SELECT path FROM files")
      .all()
      .map((row) => row.path)
      .filter((path) => !plannedSet.has(path));
  } finally {
    db.close();
  }
}

function scopedIndexApplies(databasePath: string): boolean {
  if (!existsSync(databasePath)) return true;
  try {
    if (!statSync(databasePath).isFile()) return false;
    const db = openCodemapDatabase(databasePath, true);
    try {
      if (!hasFilePlanTables(db)) return true;
      return readIndexCoverage(db).coverage === "partial";
    } finally {
      db.close();
    }
  } catch {
    return false;
  }
}

const FILE_PLAN_TABLES: readonly string[] = ["files", "dependencies"];

function hasFilePlanTables(db: CodemapDatabase): boolean {
  const present = new Set(
    db
      .query<{ name: string }>(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${FILE_PLAN_TABLES.map(
          () => "?",
        ).join(", ")})`,
      )
      .all(...FILE_PLAN_TABLES)
      .map((row) => row.name),
  );
  return FILE_PLAN_TABLES.every((table) => present.has(table));
}

export function hasIndexAt(databasePath: string): boolean {
  if (!existsSync(databasePath)) return false;
  const db = openCodemapDatabase(databasePath, true);
  try {
    return hasIndexTables(db);
  } finally {
    db.close();
  }
}

export function readCoverageAt(databasePath: string): IndexCoverage {
  if (!existsSync(databasePath)) {
    return {
      coverage: "full",
      indexed_files: 0,
      include_set_files: 0,
      anchors: [],
    };
  }
  const db = openCodemapDatabase(databasePath, true);
  try {
    return readIndexCoverage(db);
  } finally {
    db.close();
  }
}

/**
 * Anchor values a plan was built from, for the coverage marker. File lists are
 * split on the ASCII RS `changed_files` uses; prefix params count as anchors
 * because they name the covered subtree.
 */
export function scopeAnchorValues(scope: PreparedQueryScope): string[] {
  const paramNames = new Set([
    ...FILE_ANCHOR_PARAMS,
    ...SYMBOL_ANCHOR_PARAMS,
    ...(scope.plan?.prefixParams ?? []),
  ]);
  const values: string[] = [];
  for (const [name, raw] of Object.entries(scope.params ?? {})) {
    if (!paramNames.has(name)) continue;
    for (const part of String(raw).split(
      new RegExp(`[${FILE_LIST_SEPARATOR}\\r\\n]`),
    )) {
      const value = part.trim();
      if (value.length === 0 || values.includes(value)) continue;
      values.push(value);
    }
  }
  return values;
}
