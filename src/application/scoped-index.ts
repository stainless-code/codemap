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
import { buildQueryPlan } from "./query-planner";
import type { QueryPlan } from "./query-planner";
import type { RecipeParamValues } from "./recipe-params";
import { FILE_ANCHOR_PARAMS, SYMBOL_ANCHOR_PARAMS } from "./recipes-loader";
import type { RecipeAnchor, RecipePlanHints } from "./recipes-loader";
import {
  runExclusiveIndexOperation,
  runScopedIndexFilesLocked,
} from "./run-index";

/** ASCII RS joins file lists in recipe params (`codemap affected` shape). */
const FILE_LIST_SEPARATOR = "\u001e";

/**
 * What a query run is anchored on, as the planner needs it. Built by
 * {@link buildRecipeScope} from the recipe id and the params the run bound;
 * ad-hoc SQL has no scope and is treated as whole-repo.
 */
export interface PreparedQueryScope {
  anchor: RecipeAnchor;
  params?: RecipeParamValues | undefined;
  /** The recipe SQL, so the planner scopes by-name plans from its tables. */
  sql?: string | undefined;
  /** The recipe's declared walk (`plan_scope`, depth param, prefix params). */
  plan?: RecipePlanHints | undefined;
  /**
   * Every row comes from one file whose text contains the anchored name, so the
   * files that mention the name are all the recipe needs.
   */
  mentionsOnly?: boolean | undefined;
  /** The imports on disk, for a run that needs more than the scoped index. */
  scannedGraph?: ImportGraph | undefined;
}

/**
 * Whether a partial index can answer this run without a full index. A partial
 * index never holds churn, so a recipe that reads it needs the full one.
 */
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

/** One scoped run: the plan it applied, what it wrote, and the new coverage. */
export interface ScopedIndexRun {
  plan: QueryPlan;
  /** Files the targeted run covered, or all indexed files after a promotion. */
  files: number;
  elapsed_ms: number;
  coverage: IndexCoverage;
  /**
   * What the write was labelled `auto_indexed` with. A targeted run the index
   * pipeline promotes to a full rebuild covers the tree, so it reports `full`
   * instead of claiming partial coverage it did not leave behind.
   */
  mode: "scoped" | "full";
}

/**
 * Index only the files a recipe run needs, as one increment of the persistent
 * index, when the index cannot answer the run and has not been built fully,
 * then hand the plan to `read` — all in one queue slot and under one
 * `<state-dir>/index.lock` hold, so a queued full rebuild cannot interleave
 * between the write and the read the way it can when the two are separate.
 *
 * The trigger is deliberately narrow: scoped indexing runs when no usable
 * index exists (absent, missing planner tables, or predating a planner column),
 * or when the index is already partial — a second scoped run extends the first
 * one instead of redoing it. An existing full index keeps the ordinary
 * incremental refresh, and a whole-repo plan is left to the full-index path.
 *
 * Resolves `undefined` — and did not run `read` — when the run should take the
 * full-index path. The read's own value is wrapped, so a `read` that returns
 * nothing is still distinguishable from "the scoped path declined".
 */
export function runScopedIndexQuery<T>(
  scope: PreparedQueryScope,
  read: (run: ScopedIndexRun) => T | Promise<T>,
  assertWaiting: () => void = () => {},
): Promise<{ read: T } | undefined> {
  return runExclusiveIndexOperation(async () => {
    assertWaiting();
    const run = await applyScopedIndex(scope);
    if (run === undefined) return undefined;
    // Awaited, not just wrapped: an async read keeps the queue slot and the
    // index lock until it finishes, so a queued rebuild cannot interleave.
    // This is the one bypass of the whole-index guard: the plan was just
    // planned for this run and written, so the partial index covers it.
    return {
      read: await withCompleteIndex("This scoped run", () => read(run), {
        allowPartial: true,
      }),
    };
  });
}

/**
 * The scoped plan, applied. Callers hold the queue slot and the index lock; an
 * in-memory run holds the ephemeral operation queue instead.
 */
export async function applyScopedIndex(
  scope: PreparedQueryScope,
): Promise<ScopedIndexRun | undefined> {
  if (!scopeCanBePartial(scope)) return undefined;
  const config = getCodemapConfig();
  const databasePath = getDatabasePath();
  // Decide before planning. A plan over a stale full index falls back to a
  // whole-tree disk walk whose result the full-index path throws away, so the
  // full index must never pay for one.
  if (!scopedIndexApplies(databasePath)) return undefined;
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
  // A deleted file under the prefix can leave rows in an index on disk, which
  // an empty write would keep; a new in-memory index has none.
  if (
    plan.files.length === 0 &&
    scope.anchor === "file" &&
    !isEphemeralMode()
  ) {
    return undefined;
  }
  // The pre-check opened the index; a probe that still cannot read it is not a
  // writable target (a race with another process, or a broken file).
  if (plan.index === "unreadable-index") return undefined;

  const anchors = scopeAnchorValues(scope);
  // A partial index keeps the edge rows of files an earlier run covered. A file
  // that stopped importing this plan's files is not in the plan any more — the
  // plan comes from the disk, not from the partial index — so its stale edge
  // would survive this write and keep the recipe reporting it. Re-index those
  // files with the plan: the write either refreshes the edge or, for a file
  // that is gone, deletes the rows the edge lived on.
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
    // A targeted run can refresh or delete a file's rows, but not drop the rows
    // of a file that still exists and has left the include set.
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

/**
 * Files the index still records as importing part of this plan, but which the
 * plan — built from the disk — left out: the ones that dropped the import since
 * they were indexed. Their rows are the stale edges a scoped write must
 * reconcile, because nothing else re-reads them.
 */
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
          `SELECT DISTINCT from_path FROM dependencies WHERE to_path IN (${placeholders})`,
        )
        .all(...batch)) {
        if (plannedSet.has(row.from_path)) continue;
        stale.add(row.from_path);
      }
    }
  } catch {
    // An index without the planner tables has no edges to reconcile.
    return [];
  } finally {
    db.close();
  }
  return [...stale];
}

/**
 * Files a partial index already holds outside this plan. One of them may have
 * mentioned the name when it was indexed and changed since, so all are checked
 * again; the targeted run skips those whose content is the same.
 */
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

/**
 * `true` when a scoped increment may be written over the index at
 * `databasePath`.
 *
 * The states that call for one are: no index, an index missing the tables a
 * file plan reads (the increment creates them), and an already-partial index,
 * which a later scoped run extends. A **full** index is never a candidate —
 * fresh or stale, the ordinary refresh covers the tree — and an unreadable one
 * cannot be written either. Reading the coverage marker is the only decision
 * this needs, so it costs no scan of the checkout and no plan.
 */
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

/** The tables a file-anchored plan reads, and the increment writes. */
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

/** Opening a missing database leaves an empty file behind, which is no index. */
export function hasIndexAt(databasePath: string): boolean {
  if (!existsSync(databasePath)) return false;
  const db = openCodemapDatabase(databasePath, true);
  try {
    return hasIndexTables(db);
  } finally {
    db.close();
  }
}

/**
 * The index's coverage after a scoped write. An absent file is a legitimate
 * "no rows yet" shape; a read that fails throws, because reporting `full` over
 * a database the probe could not read describes neither the write nor the file.
 */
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
