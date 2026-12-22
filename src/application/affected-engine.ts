/**
 * Shared `affected-tests` preprocessor + recipe executor — used by
 * `codemap affected` (CLI) and the MCP/HTTP `affected` tool.
 */

import { existsSync } from "node:fs";

import { closeDb, openDb, openReadonlyDb } from "../db";
import { getFilesChangedSince } from "../git-changed";
import { getDatabasePath } from "../runtime";
import type { ImpactTermination } from "./impact-engine";
import { readIndexCoverage } from "./index-coverage";
import type { IndexCoverage } from "./index-coverage";
import { executeQuery } from "./query-engine";
import { reverseDependencyClosure } from "./query-planner";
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

export function executeAffectedTests(opts: {
  root: string;
  changedPaths: string[];
  testGlob?: string | undefined;
  maxDepth?: number | undefined;
}):
  | { ok: true; rows: unknown[]; warning?: string }
  | { ok: false; error: string; kind: AffectedTestsFailureKind } {
  const changedRaw = joinChangedPaths(opts.changedPaths);
  if (changedRaw.length === 0) {
    return { ok: true, rows: [] };
  }

  const declared = getQueryRecipeParams("affected-tests");
  const resolved = resolveRecipeParams({
    recipeId: "affected-tests",
    declared,
    provided: {
      changed_files: changedRaw,
      ...(opts.testGlob !== undefined ? { test_glob: opts.testGlob } : {}),
      ...(opts.maxDepth !== undefined ? { max_depth: opts.maxDepth } : {}),
    },
  });
  if (!resolved.ok) {
    return { ok: false, error: resolved.error, kind: "param" };
  }

  const sql = getQueryRecipeSql("affected-tests");
  if (sql === undefined) {
    return {
      ok: false,
      error: 'codemap affected: bundled recipe "affected-tests" missing',
      kind: "internal",
    };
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

  const rows = payload as unknown[];
  if (rows.length > 0) return { ok: true, rows };
  const db = openDb();
  try {
    const warning = graphEmptyWarning(readResolutionCoverage(db));
    return warning === null ? { ok: true, rows } : { ok: true, rows, warning };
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
  const databasePath = getDatabasePath();
  // Only an empty change set gets here without an index, and must not create one.
  if (databasePath !== ":memory:" && !existsSync(databasePath)) {
    return {
      tests: opts.tests,
      max_depth_reached: 0,
      terminated_by: "exhausted",
      coverage: summaryCoverage(readCoverageAt(databasePath)),
    };
  }
  const maxDepth = affectedMaxDepth(opts.maxDepth);
  const db = openReadonlyDb();
  try {
    const walk = reverseDependencyClosure(
      db,
      normalizeChangedPathList(opts.changedPaths),
      maxDepth + 1,
    );
    let deepest = 0;
    for (const depth of walk.values()) deepest = Math.max(deepest, depth);
    return {
      tests: opts.tests,
      max_depth_reached: Math.min(deepest, maxDepth),
      terminated_by: deepest > maxDepth ? "depth" : "exhausted",
      coverage: summaryCoverage(readIndexCoverage(db)),
    };
  } finally {
    closeDb(db, { readonly: true });
  }
}
