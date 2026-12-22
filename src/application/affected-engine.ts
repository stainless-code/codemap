/**
 * Shared `affected-tests` preprocessor + recipe executor — used by
 * `codemap affected` (CLI) and the MCP/HTTP `affected` tool.
 */

import { existsSync, readdirSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

import { appendRows } from "../append-rows";
import { closeDb, openDb, openReadonlyDb } from "../db";
import { createDiskSpelling } from "../disk-spelling";
import { getFilesChangedSince } from "../git-changed";
import {
  compileSqliteGlob,
  globMatches,
  matchesDefaultTestSuffix,
} from "../glob-match";
import {
  canonicalFsPath,
  projectRelativePathFromResolved,
} from "../path-containment";
import { getCodemapConfig, getDatabasePath, getProjectRoot } from "../runtime";
import type { ImpactTermination } from "./impact-engine";
import { readIndexCoverage } from "./index-coverage";
import type { IndexCoverage } from "./index-coverage";
import { executeQuery } from "./query-engine";
import {
  createGonePathMatcher,
  reverseDependencyClosure,
} from "./query-planner";
import {
  getQueryRecipeActions,
  getQueryRecipeParams,
  getQueryRecipeSql,
} from "./query-recipes";
import { resolveRecipeParams } from "./recipe-params";
import {
  ownImportLacksSourceEdge,
  ownPackages,
  packageNameOfSpecifier,
} from "./rename-modules";
import type { OwnPackage } from "./rename-modules";
import { createSourceReader } from "./rename-source";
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
  terminated_by:
    | Extract<ImpactTermination, "depth" | "exhausted">
    | "unresolved";
  coverage: Omit<IndexCoverage, "anchors"> & { anchor_count: number };
  /**
   * Present only when part of the answer could not be mapped, or a
   * `testReads` entry is broken.
   */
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

/**
 * Caller paths in canonical form: an absolute path inside the project
 * becomes project-relative, a trailing slash on a folder anchor is dropped,
 * and anything outside the project is kept as supplied (it matches nothing
 * and is never probed as a deleted file).
 */
/**
 * Project-relative form of `path`, or `null` outside the project. The
 * lexical check runs first; the canonicalized retry covers a root reached
 * through a symlinked prefix (`/tmp` on macOS), where the same file spells
 * two ways.
 */
function projectRelativeOf(root: string, path: string): string | null {
  const absolute = resolve(root, path);
  return (
    projectRelativePathFromResolved(root, absolute) ??
    projectRelativePathFromResolved(
      canonicalFsPath(root),
      canonicalFsPath(absolute),
    )
  );
}

export function projectRelativeChangedPaths(
  root: string,
  paths: Iterable<string>,
): string[] {
  const mapped: string[] = [];
  const spell = createDiskSpelling(root) ?? ((path: string) => path);
  for (const raw of paths) {
    let path = raw
      .trim()
      .replace(/^\.\/+/, "")
      .replace(/\/+$/u, "");
    if (isAbsolute(path)) {
      const rel = projectRelativeOf(root, path);
      if (rel !== null && rel.length > 0) path = rel;
    }
    // An absolute path that is left lies outside the project.
    mapped.push(isAbsolute(path) ? path : spell(path));
  }
  return normalizeChangedPathList(mapped);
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
    return {
      ok: true,
      paths: projectRelativeChangedPaths(opts.root, opts.paths),
    };
  }
  const ref = opts.changedSince ?? "HEAD";
  const result = getFilesChangedSince(ref, opts.root, undefined, {
    renamesAsChanges: true,
  });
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
  const gone: string[] = [];
  for (const path of projectRelativeChangedPaths(root, changedPaths)) {
    const rel = projectRelativeOf(root, path);
    if (rel === null || rel.length === 0) continue;
    if (!existsSync(resolve(root, rel))) gone.push(rel);
  }
  return gone;
}

/** What a scan of the index's import rows found for the gone paths. */
interface UnresolvedScan {
  byAnchor: Map<string, string[]>;
  /** Project-looking specifiers no mapping expands, `specifier (importer)`. */
  unmappable: string[];
}

const EMPTY_SCAN: UnresolvedScan = {
  byAnchor: new Map<string, string[]>(),
  unmappable: [],
};

/** `true` for the one read failure an older index legitimately produces. */
function isMissingTableError(err: unknown): boolean {
  return err instanceof Error && err.message.includes("no such table");
}

/** Escape a `LIKE` operand so `%`, `_`, and `\` match themselves. */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (match) => `\\${match}`);
}

/**
 * Direct importers of each gone path, from the index's own import rows:
 * rows still resolved to the gone path (or under a gone folder), plus
 * unresolved rows (static, re-export, dynamic) whose specifier expands to
 * it through the project's mappings. The resolver cannot confirm the
 * second kind — the target is gone — so the expansion stands in. Any other
 * read failure propagates instead of reading as an empty scan.
 */
function unresolvedImporters(
  db: ReturnType<typeof openReadonlyDb>,
  root: string,
  gone: readonly string[],
): UnresolvedScan {
  const byAnchor = new Map<string, string[]>();
  if (gone.length === 0) return { byAnchor, unmappable: [] };
  const add = (anchor: string, fromPath: string): void => {
    const list = byAnchor.get(anchor) ?? [];
    if (!list.includes(fromPath)) list.push(fromPath);
    byAnchor.set(anchor, list);
  };
  const anchorOf = (resolvedPath: string): string | undefined =>
    gone.find(
      (target) =>
        resolvedPath === target || resolvedPath.startsWith(`${target}/`),
    );
  try {
    for (let i = 0; i < gone.length; i += 500) {
      const chunk = gone.slice(i, i + 500);
      const placeholders = chunk.map(() => "?").join(", ");
      for (const row of db
        .query<{ file_path: string; resolved_path: string }>(
          `SELECT file_path, resolved_path FROM imports WHERE resolved_path IN (${placeholders})`,
        )
        .all(...chunk)) {
        add(row.resolved_path, row.file_path);
      }
    }
    for (const target of gone) {
      const pattern = `${escapeLike(target)}/%`;
      for (const row of db
        .query<{ file_path: string; resolved_path: string }>(
          "SELECT file_path, resolved_path FROM imports WHERE resolved_path LIKE ? ESCAPE '\\'",
        )
        .all(pattern)) {
        const anchor = anchorOf(row.resolved_path);
        if (anchor !== undefined) add(anchor, row.file_path);
      }
    }
  } catch (err) {
    if (!isMissingTableError(err)) throw err;
    return { byAnchor, unmappable: [] };
  }
  const unresolved: Array<{
    file_path: string;
    source: string;
    kind: "import" | "both";
  }> = [];
  const collect = (sql: string, kind: "import" | "both"): void => {
    try {
      appendRows(
        unresolved,
        db
          .query<{ file_path: string; source: string }>(sql)
          .all()
          .map((row) => ({ ...row, kind })),
      );
    } catch (err) {
      if (!isMissingTableError(err)) throw err;
    }
  };
  // Unresolved rows, plus resolved bare/`#` rows: the resolver picked one
  // condition target at index time, but another condition target (or a
  // later fallback in a `paths` array) may be the file now gone.
  const bare = (column: string): string =>
    `${column} NOT LIKE './%' AND ${column} NOT LIKE '../%' AND ${column} != '.' AND ${column} != '..'`;
  collect(
    `SELECT file_path, source FROM imports WHERE resolved_path IS NULL OR (${bare("source")})`,
    "both",
  );
  collect(
    `SELECT file_path, re_export_source AS source FROM exports WHERE re_export_source IS NOT NULL AND (re_export_resolved_path IS NULL OR (${bare("re_export_source")}))`,
    "import",
  );
  collect(
    `SELECT file_path, source_text AS source FROM dynamic_imports WHERE source_kind = 'literal' AND source_text IS NOT NULL AND (resolved_path IS NULL OR (${bare("source_text")}))`,
    "import",
  );
  const matcher = createGonePathMatcher(root, new Set(gone));
  for (const row of unresolved) {
    const anchor = matcher.matchingAnchor(row.file_path, row.source, row.kind);
    if (anchor !== null) add(anchor, row.file_path);
  }
  return { byAnchor, unmappable: matcher.unmappable };
}

/** The last scan, reused by the summary walk of the same run. */
let lastScan: { key: string; scan: UnresolvedScan } | null = null;

function scanCacheKey(root: string, gone: readonly string[]): string {
  const databasePath = getDatabasePath();
  let stamp = "missing";
  try {
    const stat = statSync(databasePath);
    stamp = `${stat.mtimeMs}:${stat.size}`;
  } catch {
    // No index file to stamp; the scan below answers empty.
  }
  return `${root}\u0000${stamp}\u0000${gone.join("\u0000")}`;
}

/** {@link unresolvedImporters} over a fresh read-only handle, memoized. */
function readUnresolvedImporters(
  root: string,
  changedPaths: readonly string[],
): UnresolvedScan {
  const gone = goneChangedPaths(root, changedPaths);
  if (gone.length === 0) return EMPTY_SCAN;
  const databasePath = getDatabasePath();
  if (databasePath === ":memory:" || !existsSync(databasePath)) {
    return EMPTY_SCAN;
  }
  const key = scanCacheKey(root, gone);
  if (lastScan !== null && lastScan.key === key) return lastScan.scan;
  const db = openReadonlyDb();
  try {
    const scan = unresolvedImporters(db, root, gone);
    lastScan = { key, scan };
    return scan;
  } finally {
    closeDb(db, { readonly: true });
  }
}

/**
 * Imports of the project's own packages that never reach their source:
 * a changed (or reached) file lies in such a package, something imports
 * that package by name, and the import is unresolved or lands on build
 * output instead of source — so the walk cannot credit its importers.
 * Entries read `specifier (importer)`, like the unmappable list. Importers
 * the gone scan already credited are not gaps.
 */
function ownPackageGapEntries(
  db: ReturnType<typeof openReadonlyDb>,
  root: string,
  changedPaths: readonly string[],
  reachedFiles: ReadonlySet<string>,
  creditedImporters: ReadonlySet<string>,
): string[] {
  const packages = ownPackages(db, createSourceReader(root));
  if (packages.size === 0) return [];
  const inside = (pkg: OwnPackage, file: string): boolean =>
    pkg.directory === "." ||
    file === pkg.directory ||
    file.startsWith(`${pkg.directory}/`);
  const relevant = new Map<string, OwnPackage>();
  for (const [name, pkg] of packages) {
    if (
      changedPaths.some((file) => inside(pkg, file)) ||
      [...reachedFiles].some((file) => inside(pkg, file))
    ) {
      relevant.set(name, pkg);
    }
  }
  if (relevant.size === 0) return [];
  const entries: string[] = [];
  const seen = new Set<string>();
  const bare = (column: string): string =>
    `${column} NOT LIKE './%' AND ${column} NOT LIKE '../%' AND ${column} != '.' AND ${column} != '..'`;
  const consider = (
    filePath: string,
    source: string,
    resolvedPath: string | null,
  ): void => {
    const pkg = relevant.get(packageNameOfSpecifier(source));
    if (pkg === undefined || creditedImporters.has(filePath)) return;
    if (!ownImportLacksSourceEdge(pkg, source, resolvedPath)) return;
    const entry = `${source} (${filePath})`;
    if (!seen.has(entry)) {
      seen.add(entry);
      entries.push(entry);
    }
  };
  const collect = (sql: string): void => {
    try {
      for (const row of db
        .query<{
          file_path: string;
          source: string;
          resolved_path: string | null;
        }>(sql)
        .all()) {
        consider(row.file_path, row.source, row.resolved_path);
      }
    } catch (err) {
      if (!isMissingTableError(err)) throw err;
    }
  };
  collect(
    `SELECT file_path, source, resolved_path FROM imports WHERE ${bare("source")}`,
  );
  collect(
    `SELECT file_path, re_export_source AS source, re_export_resolved_path AS resolved_path FROM exports WHERE re_export_source IS NOT NULL AND (${bare("re_export_source")})`,
  );
  collect(
    `SELECT file_path, source_text AS source, resolved_path FROM dynamic_imports WHERE source_kind = 'literal' AND source_text IS NOT NULL AND (${bare("source_text")})`,
  );
  return entries;
}

/** The "some imports could not be mapped" sentence for a scan. */
function incompleteImportWarning(unmappable: readonly string[]): string {
  // Sorted and deduped so a scoped run (gaps carried from the disk scan)
  // and a full run (gaps read from index rows) produce the same text.
  const sorted = [...new Set(unmappable)].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  const examples = sorted.slice(0, 3).join(", ");
  const more = sorted.length > 3 ? `, and ${sorted.length - 3} more` : "";
  return `codemap affected: some imports could not be mapped to files (${examples}${more}), so this result may be incomplete.`;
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
  return [...merged.values()].sort((a, b) => {
    const byDepth = Number(a.impact_depth) - Number(b.impact_depth);
    if (byDepth !== 0) return byDepth;
    const left = String(a.test_path);
    const right = String(b.test_path);
    return left < right ? -1 : left > right ? 1 : 0;
  });
}

interface TestReadLink {
  test: string;
  globs: readonly string[];
}

function testReadLinks(): TestReadLink[] {
  const links: TestReadLink[] = [];
  for (const entry of getCodemapConfig().testReads) {
    const test = normalizeChangedPathList([entry.test])[0];
    if (test === undefined) continue;
    const globs = entry.globs
      .map((glob) => glob.trim().replace(/^\.\/+/, ""))
      .filter((glob) => glob.length > 0);
    if (globs.length > 0) links.push({ test, globs });
  }
  return links;
}

/**
 * `true` when some file on disk matches `glob` — any file, indexed or not
 * (SQL seeds, snapshots, ignored fixtures). Stops at the first match and
 * skips `.git`/`node_modules`, which no declared read points into.
 */
function globMatchesAnyOnDisk(root: string, glob: string): boolean {
  const compiled = compileSqliteGlob(glob);
  if (compiled === null) return false;
  const stack: Array<{ abs: string; rel: string }> = [{ abs: root, rel: "" }];
  while (stack.length > 0) {
    const { abs, rel } = stack.pop() as { abs: string; rel: string };
    let entries: Array<{ name: string; isDirectory(): boolean }>;
    try {
      entries = readdirSync(abs, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const childRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        if (entry.name !== ".git" && entry.name !== "node_modules") {
          stack.push({ abs: resolve(abs, entry.name), rel: childRel });
        }
      } else if (compiled.test(childRel)) {
        return true;
      }
    }
  }
  return false;
}

interface TestReadAssessment {
  /** Broken-entry warnings, naming the entry. */
  warnings: string[];
  /** Links whose test is returned for this change set. */
  selected: TestReadLink[];
}

/**
 * Assess `testReads` links against a change set: which declared tests the
 * run returns, and which entries are broken. A declared test that does not
 * exist on disk warns and is never returned. A glob warns only when no file
 * on disk matches it, and the disk walk is skipped for an entry that
 * already matched a changed file. `testGlob`/`testGlobOnly` filter declared
 * tests exactly as they filter recipe rows.
 */
function assessTestReads(
  root: string,
  links: readonly TestReadLink[],
  changedPaths: readonly string[],
  filters: {
    testGlob?: string | undefined;
    testGlobOnly?: boolean | undefined;
  },
): TestReadAssessment {
  const warnings: string[] = [];
  const selected: TestReadLink[] = [];
  for (const link of links) {
    const matchedGlobs = link.globs.filter((glob) =>
      changedPaths.some((path) => globMatches(glob, path)),
    );
    const exists = existsSync(resolve(root, link.test));
    if (!exists) {
      warnings.push(`testReads entry for ${link.test}: test file not found`);
    }
    if (matchedGlobs.length === 0) {
      for (const glob of link.globs) {
        if (!globMatchesAnyOnDisk(root, glob)) {
          warnings.push(
            `testReads entry for ${link.test}: glob "${glob}" matches no file`,
          );
        }
      }
    }
    if (!exists || matchedGlobs.length === 0) continue;
    if (filters.testGlobOnly === true) {
      const kept =
        filters.testGlob !== undefined
          ? globMatches(filters.testGlob, link.test)
          : matchesDefaultTestSuffix(link.test);
      if (!kept) continue;
    } else if (
      filters.testGlob !== undefined &&
      !globMatches(filters.testGlob, link.test)
    ) {
      continue;
    }
    selected.push(link);
  }
  return { warnings, selected };
}

export function executeAffectedTests(opts: {
  root: string;
  changedPaths: string[];
  testGlob?: string | undefined;
  maxDepth?: number | undefined;
  testGlobOnly?: boolean | undefined;
  /** Own-package gaps the planner carried on the scope (scoped runs). */
  ownPackageGaps?: readonly string[] | undefined;
}):
  | {
      ok: true;
      rows: unknown[];
      /** The imports-mostly-unresolved warning (graph channel). */
      warning?: string;
      /** General warnings: unmappable imports and broken `testReads` entries. */
      generalWarning?: string;
    }
  | { ok: false; error: string; kind: AffectedTestsFailureKind } {
  const changedPaths = projectRelativeChangedPaths(
    opts.root,
    opts.changedPaths,
  );
  const assessment = assessTestReads(opts.root, testReadLinks(), changedPaths, {
    testGlob: opts.testGlob,
    testGlobOnly: opts.testGlobOnly,
  });
  if (joinChangedPaths(changedPaths).length === 0) {
    return assessment.warnings.length === 0
      ? { ok: true, rows: [] }
      : { ok: true, rows: [], generalWarning: assessment.warnings.join("; ") };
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

  const main = runRecipe(changedPaths, opts.maxDepth);
  if (!main.ok) return main;
  let rows = main.rows;

  const scan = readUnresolvedImporters(opts.root, changedPaths);
  const importers = [...new Set([...scan.byAnchor.values()].flat())];
  const depth = affectedMaxDepth(opts.maxDepth);
  if (importers.length > 0 && depth > 0) {
    const extra = runRecipe(importers, depth - 1);
    if (!extra.ok) return extra;
    rows = mergeAffectedRows(rows, extra.rows, 1);
  }

  if (assessment.selected.length > 0 && depth >= 1) {
    const actions = getQueryRecipeActions("affected-tests");
    rows = mergeAffectedRows(
      rows,
      assessment.selected.map((link) => ({
        test_path: link.test,
        impact_depth: 1,
        ...(actions !== undefined ? { actions } : {}),
      })),
      0,
    );
  }

  let ownPackageGaps: string[] = [];
  {
    const databasePath = getDatabasePath();
    if (databasePath !== ":memory:" && existsSync(databasePath)) {
      const db = openReadonlyDb();
      try {
        const reached = reverseDependencyClosure(
          db,
          changedPaths,
          depth + 1,
          scan.byAnchor,
        );
        ownPackageGaps = ownPackageGapEntries(
          db,
          opts.root,
          changedPaths,
          new Set(reached.keys()),
          new Set(importers),
        );
      } finally {
        closeDb(db, { readonly: true });
      }
    }
  }

  const warnings: string[] = [];
  const unmappable = [
    ...scan.unmappable,
    ...ownPackageGaps,
    ...(opts.ownPackageGaps ?? []),
  ];
  if (unmappable.length > 0) {
    warnings.push(incompleteImportWarning(unmappable));
  }
  if (assessment.warnings.length > 0) {
    warnings.push(assessment.warnings.join("; "));
  }
  let graphWarning: string | undefined;
  if (rows.length === 0) {
    const db = openDb();
    try {
      graphWarning = graphEmptyWarning(readResolutionCoverage(db)) ?? undefined;
    } finally {
      closeDb(db, { readonly: true });
    }
  }
  return {
    ok: true,
    rows,
    ...(graphWarning !== undefined ? { warning: graphWarning } : {}),
    ...(warnings.length > 0 ? { generalWarning: warnings.join("\n") } : {}),
  };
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
  /** Own-package gaps the planner carried on the scope (scoped runs). */
  ownPackageGaps?: readonly string[] | undefined;
}): AffectedSummary {
  const links = testReadLinks();
  const assessment = assessTestReads(
    getProjectRoot(),
    links,
    projectRelativeChangedPaths(getProjectRoot(), opts.changedPaths),
    {},
  );
  const readWarnings = assessment.warnings;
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
  const root = getProjectRoot();
  const changedPaths = projectRelativeChangedPaths(root, opts.changedPaths);
  const scan = readUnresolvedImporters(root, changedPaths);
  const db = openReadonlyDb();
  try {
    const walk = reverseDependencyClosure(
      db,
      changedPaths,
      maxDepth + 1,
      scan.byAnchor,
    );
    let deepest = 0;
    for (const depth of walk.values()) deepest = Math.max(deepest, depth);
    const ownPackageGaps = ownPackageGapEntries(
      db,
      root,
      changedPaths,
      new Set(walk.keys()),
      new Set([...scan.byAnchor.values()].flat()),
    );
    const unmappable = [
      ...scan.unmappable,
      ...ownPackageGaps,
      ...(opts.ownPackageGaps ?? []),
    ];
    // A declared test counts toward the depth only when it is returned:
    // selected by a glob match, present on disk, and within the depth cap.
    if (assessment.selected.length > 0 && maxDepth >= 1) {
      deepest = Math.max(deepest, 1);
    }
    return {
      tests: opts.tests,
      max_depth_reached: Math.min(deepest, maxDepth),
      terminated_by:
        deepest > maxDepth
          ? "depth"
          : unmappable.length > 0
            ? "unresolved"
            : "exhausted",
      coverage: summaryCoverage(readIndexCoverage(db)),
      ...(() => {
        const summaryWarnings = [
          ...(unmappable.length > 0
            ? [incompleteImportWarning(unmappable)]
            : []),
          ...readWarnings,
        ];
        return summaryWarnings.length > 0 ? { warnings: summaryWarnings } : {};
      })(),
    };
  } finally {
    closeDb(db, { readonly: true });
  }
}
