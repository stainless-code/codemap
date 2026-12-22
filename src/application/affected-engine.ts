/**
 * Shared `affected-tests` preprocessor + recipe executor — used by
 * `codemap affected` (CLI) and the MCP/HTTP `affected` tool.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";

import { closeDb, openDb, openReadonlyDb } from "../db";
import { getFilesChangedSince } from "../git-changed";
import { getCodemapConfig, getDatabasePath, getProjectRoot } from "../runtime";
import type { ImpactTermination } from "./impact-engine";
import { readIndexCoverage } from "./index-coverage";
import type { IndexCoverage } from "./index-coverage";
import { collectFiles, runtimeIndexContext } from "./index-engine";
import { executeQuery } from "./query-engine";
import {
  reverseDependencyClosure,
  specifierMatchesGonePath,
} from "./query-planner";
import {
  getQueryRecipeActions,
  getQueryRecipeParams,
  getQueryRecipeSql,
} from "./query-recipes";
import { resolveRecipeParams } from "./recipe-params";
import {
  graphEmptyWarning,
  readResolutionCoverage,
} from "./resolution-coverage";
import { readCoverageAt } from "./scoped-index";

/** Delimiter for `affected-tests.changed_files` (ASCII RS). */
export const CHANGED_PATH_DELIM = "\u001e";

/** MCP content-block prefix for the {@link AffectedSummary}. */
export const AFFECTED_SUMMARY_MCP_PREFIX = "@codemap/affected_summary\n";

/** Whether an `affected` answer is complete. */
export interface AffectedSummary {
  tests: number;
  /** Deepest hop the walk reached, counting every file, not only tests. */
  max_depth_reached: number;
  /** `depth` only when a file past `max_depth` was left unvisited. */
  terminated_by: Extract<ImpactTermination, "depth" | "exhausted">;
  coverage: Omit<IndexCoverage, "anchors"> & { anchor_count: number };
  /** `testReads` entries that matched no test file or no file. */
  warnings?: string[];
}

function summaryCoverage(coverage: IndexCoverage): AffectedSummary["coverage"] {
  const { anchors, ...rest } = coverage;
  return { ...rest, anchor_count: anchors.length };
}

export type AffectedTestsFailureKind = "param" | "query" | "internal";

/** Trim, drop `./`, dedupe; preserve first-occurrence order. */
export function normalizeChangedPathList(paths: Iterable<string>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of paths) {
    const path = raw.trim().replace(/^\.\/+/, "");
    if (path.length === 0 || seen.has(path)) continue;
    seen.add(path);
    out.push(path);
  }
  return out;
}

/** Join project-relative paths for the `affected-tests` recipe param. */
export function joinChangedPaths(paths: Iterable<string>): string {
  return normalizeChangedPathList(paths).join(CHANGED_PATH_DELIM);
}

function formatChangedSinceError(
  error: string,
  errorStyle: "cli" | "agent",
): string {
  if (errorStyle === "agent") {
    return error.replaceAll("--changed-since", "changed_since");
  }
  return error;
}

/**
 * Resolve changed paths for agent transports: explicit `paths` wins;
 * otherwise git diff + working tree vs `changedSince` (default `HEAD`).
 *
 * `paths: []` skips git (explicit empty). Omit `paths` to discover via git.
 */
export function resolveAffectedChangedPaths(opts: {
  root: string;
  paths?: string[] | undefined;
  changedSince?: string | undefined;
  /** Git error prefix: CLI `--changed-since` vs MCP `changed_since`. */
  errorStyle?: "cli" | "agent";
}): { ok: true; paths: string[] } | { ok: false; error: string } {
  if (opts.paths !== undefined) {
    return { ok: true, paths: normalizeChangedPathList(opts.paths) };
  }
  const ref = opts.changedSince ?? "HEAD";
  const result = getFilesChangedSince(ref, opts.root);
  if (!result.ok) {
    return {
      ok: false,
      error: formatChangedSinceError(result.error, opts.errorStyle ?? "cli"),
    };
  }
  return { ok: true, paths: normalizeChangedPathList(result.files) };
}

/** Changed paths with no file on disk: deleted, or renamed away from. */
function goneChangedPaths(
  root: string,
  changedPaths: readonly string[],
): string[] {
  return normalizeChangedPathList(changedPaths).filter(
    (path) => !existsSync(join(root, path)),
  );
}

/**
 * Direct importers of each gone path, from the index's own import rows:
 * rows still resolved to the gone path, plus unresolved rows (static,
 * re-export, dynamic) whose specifier names it. The resolver cannot
 * confirm the second kind — the target is gone — so the planner's
 * gone-path comparison stands in, and over-selecting is accepted.
 */
function unresolvedImporters(
  db: ReturnType<typeof openReadonlyDb>,
  gone: readonly string[],
): Map<string, string[]> {
  const byAnchor = new Map<string, string[]>();
  if (gone.length === 0) return byAnchor;
  const add = (anchor: string, fromPath: string): void => {
    const list = byAnchor.get(anchor) ?? [];
    if (!list.includes(fromPath)) list.push(fromPath);
    byAnchor.set(anchor, list);
  };
  const placeholders = gone.map(() => "?").join(", ");
  try {
    for (const row of db
      .query<{ file_path: string; resolved_path: string }>(
        `SELECT file_path, resolved_path FROM imports WHERE resolved_path IN (${placeholders})`,
      )
      .all(...gone)) {
      add(row.resolved_path, row.file_path);
    }
  } catch {
    return byAnchor;
  }
  const unresolved: Array<{ file_path: string; source: string }> = [];
  const collect = (sql: string): void => {
    try {
      unresolved.push(
        ...db.query<{ file_path: string; source: string }>(sql).all(),
      );
    } catch {
      // An index predating a table has no rows to reconcile from it.
    }
  };
  collect("SELECT file_path, source FROM imports WHERE resolved_path IS NULL");
  collect(
    "SELECT file_path, re_export_source AS source FROM exports WHERE re_export_source IS NOT NULL AND re_export_resolved_path IS NULL",
  );
  collect(
    "SELECT file_path, source_text AS source FROM dynamic_imports WHERE source_kind = 'literal' AND resolved_path IS NULL AND source_text IS NOT NULL",
  );
  for (const row of unresolved) {
    for (const anchor of gone) {
      if (
        specifierMatchesGonePath(row.file_path, row.source, new Set([anchor]))
      ) {
        add(anchor, row.file_path);
      }
    }
  }
  return byAnchor;
}

/** {@link unresolvedImporters} over a fresh read-only handle, or none. */
function readUnresolvedImporters(
  root: string,
  changedPaths: readonly string[],
): Map<string, string[]> {
  const gone = goneChangedPaths(root, changedPaths);
  if (gone.length === 0) return new Map();
  const databasePath = getDatabasePath();
  if (databasePath === ":memory:" || !existsSync(databasePath)) {
    return new Map();
  }
  const db = openReadonlyDb();
  try {
    return unresolvedImporters(db, gone);
  } finally {
    closeDb(db, { readonly: true });
  }
}

function mergeAffectedRows(
  base: unknown[],
  extra: unknown[],
  depthOffset: number,
): unknown[] {
  const merged = new Map<string, Record<string, unknown>>();
  const offer = (row: unknown, offset: number): void => {
    if (typeof row !== "object" || row === null || !("test_path" in row)) {
      return;
    }
    const record = row as Record<string, unknown>;
    const testPath = String(record.test_path);
    const depth =
      (typeof record.impact_depth === "number" ? record.impact_depth : 0) +
      offset;
    const existing = merged.get(testPath);
    if (
      existing !== undefined &&
      typeof existing.impact_depth === "number" &&
      existing.impact_depth <= depth
    ) {
      return;
    }
    merged.set(testPath, { ...record, impact_depth: depth });
  };
  for (const row of base) offer(row, 0);
  for (const row of extra) offer(row, depthOffset);
  return [...merged.values()].sort(
    (a, b) =>
      Number(a.impact_depth) - Number(b.impact_depth) ||
      String(a.test_path).localeCompare(String(b.test_path)),
  );
}

interface TestReadLink {
  test: string;
  globs: readonly string[];
}

function testReadLinks(): TestReadLink[] {
  const links: TestReadLink[] = [];
  for (const entry of getCodemapConfig().testReads) {
    const test = normalizeChangedPathList([entry.test])[0];
    if (test !== undefined) links.push({ test, globs: entry.globs });
  }
  return links;
}

/** SQLite `GLOB` dialect: `*` matches any run including `/`, `?` one char. */
function globRegExp(glob: string): RegExp {
  let out = "^";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i] as string;
    if (ch === "*") {
      out += ".*";
    } else if (ch === "?") {
      out += ".";
    } else if (ch === "[") {
      let j = i + 1;
      if (glob[j] === "^") j++;
      if (glob[j] === "]") j++;
      while (j < glob.length && glob[j] !== "]") j++;
      if (j >= glob.length) {
        out += "\\[";
      } else {
        out += `[${glob.slice(i + 1, j).replace(/\\/g, "\\\\")}]`;
        i = j;
      }
    } else {
      out += ch.replace(/[.+^${}()|\\]/g, "\\$&");
    }
  }
  return new RegExp(`${out}$`);
}

function globMatches(glob: string, path: string): boolean {
  return globRegExp(glob).test(path);
}

function testReadWarnings(links: readonly TestReadLink[]): string[] {
  if (links.length === 0) return [];
  let files: ReadonlySet<string>;
  try {
    files = new Set(collectFiles(runtimeIndexContext()));
  } catch {
    return [];
  }
  const warnings: string[] = [];
  for (const link of links) {
    if (!files.has(link.test)) {
      warnings.push(`testReads entry for ${link.test}: test file not found`);
    }
    for (const glob of link.globs) {
      if (![...files].some((file) => globMatches(glob, file))) {
        warnings.push(
          `testReads entry for ${link.test}: glob "${glob}" matches no file`,
        );
      }
    }
  }
  return warnings;
}

export function executeAffectedTests(opts: {
  root: string;
  changedPaths: string[];
  testGlob?: string | undefined;
  maxDepth?: number | undefined;
  testGlobOnly?: boolean | undefined;
}):
  | { ok: true; rows: unknown[]; warning?: string }
  | { ok: false; error: string; kind: AffectedTestsFailureKind } {
  const changedRaw = joinChangedPaths(opts.changedPaths);
  if (changedRaw.length === 0) {
    return { ok: true, rows: [] };
  }

  const sql = getQueryRecipeSql("affected-tests");
  if (sql === undefined) {
    return {
      ok: false,
      error: 'codemap affected: bundled recipe "affected-tests" missing',
      kind: "internal",
    };
  }

  const declared = getQueryRecipeParams("affected-tests");
  const runRecipe = (
    changedPaths: string[],
    maxDepth: number | undefined,
  ):
    | { ok: true; rows: unknown[] }
    | { ok: false; error: string; kind: "param" | "query" } => {
    const resolved = resolveRecipeParams({
      recipeId: "affected-tests",
      declared,
      provided: {
        changed_files: joinChangedPaths(changedPaths),
        ...(opts.testGlob !== undefined ? { test_glob: opts.testGlob } : {}),
        ...(maxDepth !== undefined ? { max_depth: maxDepth } : {}),
        ...(opts.testGlobOnly !== undefined
          ? { test_glob_only: opts.testGlobOnly }
          : {}),
      },
    });
    if (!resolved.ok) {
      return { ok: false, error: resolved.error, kind: "param" };
    }
    const payload = executeQuery({
      sql,
      bindValues: resolved.values,
      root: opts.root,
      recipeActions: getQueryRecipeActions("affected-tests"),
    });
    if (
      payload !== null &&
      typeof payload === "object" &&
      !Array.isArray(payload) &&
      "error" in payload
    ) {
      return {
        ok: false,
        error: String((payload as { error: string }).error),
        kind: "query",
      };
    }
    return { ok: true, rows: payload as unknown[] };
  };

  const main = runRecipe(opts.changedPaths, opts.maxDepth);
  if (!main.ok) return main;
  let rows = main.rows;

  const byAnchor = readUnresolvedImporters(opts.root, opts.changedPaths);
  const importers = [...new Set([...byAnchor.values()].flat())];
  const depth = affectedMaxDepth(opts.maxDepth);
  if (importers.length > 0 && depth > 0) {
    const extra = runRecipe(importers, depth - 1);
    if (extra.ok) rows = mergeAffectedRows(rows, extra.rows, 1);
  }

  const links = testReadLinks();
  const readWarnings = testReadWarnings(links);
  if (links.length > 0 && depth >= 1) {
    const changed = normalizeChangedPathList(opts.changedPaths);
    const matched = links.filter((link) =>
      link.globs.some((glob) =>
        changed.some((path) => globMatches(glob, path)),
      ),
    );
    if (matched.length > 0) {
      const actions = getQueryRecipeActions("affected-tests");
      rows = mergeAffectedRows(
        rows,
        matched.map((link) => ({
          test_path: link.test,
          impact_depth: 1,
          ...(actions !== undefined ? { actions } : {}),
        })),
        0,
      );
    }
  }
  const declaredWarning =
    readWarnings.length > 0 ? readWarnings.join("; ") : undefined;

  if (rows.length > 0) {
    return declaredWarning === undefined
      ? { ok: true, rows }
      : { ok: true, rows, warning: declaredWarning };
  }
  const db = openDb();
  try {
    const graphWarning = graphEmptyWarning(readResolutionCoverage(db));
    const warning = [declaredWarning, graphWarning]
      .filter((part) => part !== undefined)
      .join("; ");
    return warning.length > 0
      ? { ok: true, rows, warning }
      : { ok: true, rows };
  } finally {
    closeDb(db, { readonly: true });
  }
}

/** `max_depth` of a run: the caller's value, else the recipe's default. */
export function affectedMaxDepth(maxDepth: number | undefined): number {
  const declared = getQueryRecipeParams("affected-tests")?.find(
    (param) => param.name === "max_depth",
  );
  return maxDepth ?? Number(declared?.default ?? 50);
}

/**
 * Summarize a run {@link executeAffectedTests} answered. The walk goes one hop
 * past the cap, so a scoped index has to cover that hop too.
 */
export function summarizeAffected(opts: {
  changedPaths: string[];
  maxDepth?: number | undefined;
  tests: number;
}): AffectedSummary {
  const links = testReadLinks();
  const readWarnings = testReadWarnings(links);
  const databasePath = getDatabasePath();
  // Only an empty change set gets here without an index, and must not create one.
  if (databasePath !== ":memory:" && !existsSync(databasePath)) {
    return {
      tests: opts.tests,
      max_depth_reached: 0,
      terminated_by: "exhausted",
      coverage: summaryCoverage(readCoverageAt(databasePath)),
      ...(readWarnings.length > 0 ? { warnings: readWarnings } : {}),
    };
  }
  const maxDepth = affectedMaxDepth(opts.maxDepth);
  const db = openReadonlyDb();
  try {
    const extraImporters = unresolvedImporters(
      db,
      goneChangedPaths(getProjectRoot(), opts.changedPaths),
    );
    const walk = reverseDependencyClosure(
      db,
      normalizeChangedPathList(opts.changedPaths),
      maxDepth + 1,
      extraImporters,
    );
    let deepest = 0;
    for (const depth of walk.values()) deepest = Math.max(deepest, depth);
    const changed = normalizeChangedPathList(opts.changedPaths);
    if (
      links.some((link) =>
        link.globs.some((glob) =>
          changed.some((path) => globMatches(glob, path)),
        ),
      )
    ) {
      deepest = Math.max(deepest, 1);
    }
    return {
      tests: opts.tests,
      max_depth_reached: Math.min(deepest, maxDepth),
      terminated_by: deepest > maxDepth ? "depth" : "exhausted",
      coverage: summaryCoverage(readIndexCoverage(db)),
      ...(readWarnings.length > 0 ? { warnings: readWarnings } : {}),
    };
  } finally {
    closeDb(db, { readonly: true });
  }
}
