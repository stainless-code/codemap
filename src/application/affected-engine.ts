import { existsSync, readdirSync, statSync } from "node:fs";
import { isAbsolute, posix, resolve } from "node:path";

import { appendRows } from "../append-rows";
import { closeDb, openDb, openReadonlyDb } from "../db";
import { createDiskSpelling } from "../disk-spelling";
import { getFilesChangedSince } from "../git-changed";
import {
  compileSqliteGlob,
  globMatches,
  matchesDefaultTestSuffix,
} from "../glob-match";
import { createOwnPackages } from "../own-packages";
import { projectRelativePathLexicalThenCanonical } from "../path-containment";
import { createProjectPathNormalizer } from "../repo-paths";
import { getCodemapConfig, getDatabasePath, getProjectRoot } from "../runtime";
import {
  AFFECTED_DEFAULT_MAX_DEPTH,
  AFFECTED_TEST_ACTIONS,
  AFFECTED_TESTS_SQL,
} from "./affected-tests-query";
import { answerActions } from "./answer-notes";
import type { ImpactTermination } from "./impact-engine";
import { readIndexCoverage } from "./index-coverage";
import type { IndexCoverage } from "./index-coverage";
import { count } from "./name-paths";
import {
  createPackageDependents,
  indexedGraph,
  walkWithPackages,
} from "./package-fallback";
import type { ImportGraph, ReachedFile } from "./package-fallback";
import { executeQuery } from "./query-engine";
import {
  FILE_LIST_SEPARATOR,
  createGonePathMatcher,
  escapeLike,
  reverseDependencyClosure,
} from "./query-planner";
import type { RecipeAction } from "./recipes-loader";
import {
  graphEmptyWarning,
  readResolutionCoverage,
} from "./resolution-coverage";
import { readCoverageAt } from "./scoped-index";

/** Delimiter for the changed paths the query binds (ASCII RS). */
export const CHANGED_PATH_DELIM = FILE_LIST_SEPARATOR;

export interface AffectedSummary {
  tests: number;
  max_depth_reached: number;
  terminated_by:
    | Extract<ImpactTermination, "depth" | "exhausted">
    | "unresolved";
  coverage: Omit<IndexCoverage, "anchors"> & { anchor_count: number };
  warnings?: string[];
}

function summaryCoverage(coverage: IndexCoverage): AffectedSummary["coverage"] {
  const { anchors, ...rest } = coverage;
  return { ...rest, anchor_count: anchors.length };
}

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

function projectRelativeOf(root: string, path: string): string | null {
  return projectRelativePathLexicalThenCanonical(root, resolve(root, path));
}

export function projectRelativeChangedPaths(
  root: string,
  paths: Iterable<string>,
): string[] {
  const mapped: string[] = [];
  const spell = createDiskSpelling(root) ?? ((path: string) => path);
  const normalize = createProjectPathNormalizer(root);
  for (const raw of paths) {
    let path = raw
      .trim()
      .replace(/^\.\/+/, "")
      .replace(/\/+$/u, "");
    if (isAbsolute(path)) {
      const rel = projectRelativeOf(root, path);
      if (rel !== null && rel.length > 0) path = rel;
      mapped.push(isAbsolute(path) ? path : spell(path));
      continue;
    }
    mapped.push(spell(normalize(path)));
  }
  return normalizeChangedPathList(mapped);
}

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

export function resolveAffectedChangedPaths(opts: {
  root: string;
  paths?: string[] | undefined;
  changedSince?: string | undefined;
  stateDir?: string | undefined;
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
    stateDir: opts.stateDir,
  });
  if (!result.ok) {
    return {
      ok: false,
      error: formatChangedSinceError(result.error, opts.errorStyle ?? "cli"),
    };
  }
  return { ok: true, paths: normalizeChangedPathList(result.files) };
}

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

interface UnresolvedScan {
  byAnchor: Map<string, string[]>;
  unmappable: string[];
}

const EMPTY_SCAN: UnresolvedScan = {
  byAnchor: new Map<string, string[]>(),
  unmappable: [],
};

function isMissingTableError(err: unknown): boolean {
  return err instanceof Error && err.message.includes("no such table");
}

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

let lastScan: { key: string; scan: UnresolvedScan } | null = null;

function indexFileStamp(databasePath: string): string {
  let stat: ReturnType<typeof statSync> | undefined;
  try {
    stat = statSync(databasePath);
  } catch {
    return "missing";
  }
  return `${stat.mtimeMs}:${stat.size}`;
}

function scanCacheKey(root: string, gone: readonly string[]): string {
  const stamp = indexFileStamp(getDatabasePath());
  return `${root}\u0000${stamp}\u0000${gone.join("\u0000")}`;
}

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

interface AffectedWalk {
  packageTests: {
    test_path: string;
    depth: number;
    unfollowedImport: string;
  }[];
  deepest: number;
  isCut: boolean;
  unreadableManifests: Set<string>;
}

function walkAffected(
  {
    root,
    changedPaths,
    maxDepth,
    goneImporters,
    scannedGraph,
  }: {
    root: string;
    changedPaths: readonly string[];
    maxDepth: number;
    goneImporters: ReadonlyMap<string, readonly string[]>;
    scannedGraph: ImportGraph | undefined;
  },
  isTest: (file: string, hasTestSuite: () => boolean) => boolean,
): AffectedWalk {
  const db = openReadonlyDb();
  try {
    const followed = reverseDependencyClosure(
      db,
      changedPaths,
      maxDepth + 1,
      goneImporters,
    );
    const graph =
      scannedGraph !== undefined && readIndexCoverage(db).coverage === "partial"
        ? scannedGraph
        : indexedGraph(db, root);
    const ownPackages = createOwnPackages(root);
    const packageDependents = createPackageDependents(root, ownPackages, graph);
    const usesPackages = [...followed.keys()].some(
      (file) => packageDependents(file).length > 0,
    );
    const reached = usesPackages
      ? walkWithPackages(
          graph,
          packageDependents,
          changedPaths,
          maxDepth + 1,
          goneImporters,
        )
      : new Map<string, ReachedFile>();

    const walk: AffectedWalk = {
      packageTests: [],
      deepest: 0,
      isCut: false,
      unreadableManifests: new Set(),
    };
    const visit = (file: string, depth: number): void => {
      walk.deepest = Math.max(walk.deepest, depth);
      if (matchesDefaultTestSuffix(file)) return;
      for (const path of ownPackages.unreadableAround(posix.dirname(file))) {
        walk.unreadableManifests.add(path);
      }
    };
    for (const [file, depth] of followed) {
      if (depth <= maxDepth) visit(file, depth);
      else if ((reached.get(file)?.depth ?? depth) > maxDepth)
        walk.isCut = true;
    }
    for (const [file, { depth, unfollowedImport }] of reached) {
      if ((followed.get(file) ?? Infinity) <= maxDepth) continue;
      if (depth > maxDepth) {
        walk.isCut = true;
        continue;
      }
      visit(file, depth);
      if (
        unfollowedImport !== undefined &&
        isTest(file, () => graph.hasTestSuite(file))
      ) {
        walk.packageTests.push({ test_path: file, depth, unfollowedImport });
      }
    }
    return walk;
  } finally {
    closeDb(db, { readonly: true });
  }
}

export function isSelectedTest(
  file: string,
  { testGlob, testGlobOnly }: TestFilter,
  hasTestSuite: () => boolean,
): boolean {
  if (testGlobOnly === true) return matchesTestGlob(file, testGlob);
  const hasTestName =
    testGlob === undefined
      ? /\.(?:test|spec)\.[jt]sx?$/.test(file)
      : globMatches(testGlob, file);
  return hasTestName || hasTestSuite();
}

function matchesTestGlob(file: string, testGlob: string | undefined): boolean {
  return testGlob === undefined
    ? matchesDefaultTestSuffix(file)
    : globMatches(testGlob, file);
}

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

function openEndWarnings(
  { unmappable }: UnresolvedScan,
  { unreadableManifests }: AffectedWalk,
): string[] {
  const warnings: string[] = [];
  if (unmappable.length > 0) warnings.push(incompleteImportWarning(unmappable));
  if (unreadableManifests.size > 0) {
    const paths = [...unreadableManifests].sort().join(", ");
    warnings.push(
      `codemap affected: ${paths} could not be read, so tests that import this package by name may be missing.`,
    );
  }
  return warnings;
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
  warnings: string[];
  selected: TestReadLink[];
}

function assessTestReads(
  root: string,
  links: readonly TestReadLink[],
  changedPaths: readonly string[],
  filters: TestFilter,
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
      if (!matchesTestGlob(link.test, filters.testGlob)) continue;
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

interface TestFilter {
  testGlob?: string | undefined;
  testGlobOnly?: boolean | undefined;
}

interface AffectedRunOpts extends TestFilter {
  root: string;
  changedPaths: string[];
  maxDepth?: number | undefined;
  scannedGraph?: ImportGraph | undefined;
}

export function executeAffectedTests(opts: AffectedRunOpts):
  | {
      ok: true;
      intro: string;
      rows: unknown[];
      warning?: string;
      generalWarning?: string;
      actions?: readonly RecipeAction[];
    }
  | { ok: false; error: string } {
  const changedPaths = projectRelativeChangedPaths(
    opts.root,
    opts.changedPaths,
  );
  const assessment = assessTestReads(opts.root, testReadLinks(), changedPaths, {
    testGlob: opts.testGlob,
    testGlobOnly: opts.testGlobOnly,
  });
  if (joinChangedPaths(changedPaths).length === 0) {
    return {
      ok: true,
      intro: "No file has changed, so there is no test file to list.",
      rows: [],
      ...(assessment.warnings.length > 0 && {
        generalWarning: assessment.warnings.join("; "),
      }),
    };
  }

  const runQuery = (
    changedPaths: string[],
    maxDepth: number | undefined,
  ): { ok: true; rows: unknown[] } | { ok: false; error: string } => {
    const payload = executeQuery({
      sql: AFFECTED_TESTS_SQL,
      bindValues: [
        joinChangedPaths(changedPaths),
        opts.testGlob ?? null,
        affectedMaxDepth(maxDepth),
        opts.testGlobOnly === true ? 1 : 0,
      ],
      root: opts.root,
    });
    if (
      payload !== null &&
      typeof payload === "object" &&
      !Array.isArray(payload) &&
      "error" in payload
    ) {
      return { ok: false, error: String((payload as { error: string }).error) };
    }
    return { ok: true, rows: payload as unknown[] };
  };

  const main = runQuery(changedPaths, opts.maxDepth);
  if (!main.ok) return main;
  let rows = main.rows;

  const scan = readUnresolvedImporters(opts.root, changedPaths);
  const importers = [...new Set([...scan.byAnchor.values()].flat())];
  const depth = affectedMaxDepth(opts.maxDepth);
  if (importers.length > 0 && depth > 0) {
    const extra = runQuery(importers, depth - 1);
    if (!extra.ok) return extra;
    rows = mergeAffectedRows(rows, extra.rows, 1);
  }

  const walk = walkAffected(
    {
      ...opts,
      changedPaths,
      maxDepth: depth,
      goneImporters: scan.byAnchor,
      scannedGraph: opts.scannedGraph,
    },
    (file, hasTestSuite) => isSelectedTest(file, opts, hasTestSuite),
  );
  rows = mergeAffectedRows(
    rows,
    walk.packageTests.map(({ test_path, depth, unfollowedImport }) => ({
      test_path,
      impact_depth: depth,
      package_fallback: unfollowedImport,
    })),
    0,
  );
  const linked = rows as AffectedRow[];
  if (assessment.selected.length > 0 && depth >= 1) {
    rows = mergeAffectedRows(
      linked,
      assessment.selected.map((link) => ({
        test_path: link.test,
        impact_depth: 1,
      })),
      0,
    );
  }

  const warnings = openEndWarnings(scan, walk);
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
    intro: describeAffected(linked, {
      changedPaths,
      addedByReads: rows.length - linked.length,
      filter: opts,
      cutAt: walk.isCut ? depth : undefined,
    }),
    rows,
    ...answerActions(rows, AFFECTED_TEST_ACTIONS),
    ...(graphWarning !== undefined ? { warning: graphWarning } : {}),
    ...(warnings.length > 0 ? { generalWarning: warnings.join("\n") } : {}),
  };
}

interface AffectedRow {
  test_path: string;
  impact_depth: number;
  package_fallback?: string;
}

function describeAffected(
  linked: readonly AffectedRow[],
  {
    changedPaths,
    addedByReads,
    filter: { testGlob, testGlobOnly },
    cutAt,
  }: {
    changedPaths: readonly string[];
    addedByReads: number;
    filter: TestFilter;
    cutAt: number | undefined;
  },
): string {
  const importing = linked.filter(({ impact_depth }) => impact_depth > 0);
  const changedTests = linked.filter(({ impact_depth }) => impact_depth === 0);
  const byPackage = importing.filter(
    ({ package_fallback }) => package_fallback !== undefined,
  ).length;
  const [first] = changedPaths;
  const what =
    changedPaths.length === 1
      ? `\`${first}\``
      : `one of the ${changedPaths.length} changed files`;
  const isOne = importing.length === 1;
  const other = changedTests.length > 0 ? "other test file" : "test file";
  const counted =
    testGlob === undefined
      ? ""
      : `Counting only files that match \`${testGlob}\`${testGlobOnly ? "" : " or in which codemap finds a test"}, `;
  return [
    changedTests.length > 0
      ? `${count(changedTests.length, "changed file")} ${changedTests.length === 1 ? "is a test file itself" : "are test files themselves"}.`
      : "",
    importing.length === 0
      ? `${counted}${counted ? "no" : "No"} ${other} imports ${what}, directly or through other files.`
      : `${counted}${count(importing.length, other)} ${isOne ? "imports" : "import"} ${what}, directly or through other files.`,
    byPackage > 0
      ? `For ${byPackage} of them codemap only knows the package that they import (\`package_fallback\`).`
      : "",
    addedByReads > 0
      ? `The setting \`testReads\` adds ${count(addedByReads, "test file")}.`
      : "",
    cutAt === undefined
      ? ""
      : `The search stopped at \`max_depth\` ${cutAt}, so there may be more.`,
    importing.length === 0
      ? ""
      : `codemap doesn't know ${isOne ? "whether it runs" : "which of them run"} a certain function. \`impact <function>\` lists the callers of one.`,
  ]
    .filter(Boolean)
    .join(" ");
}

export function affectedMaxDepth(maxDepth: number | undefined): number {
  return maxDepth ?? AFFECTED_DEFAULT_MAX_DEPTH;
}

/** The walk goes one hop past the cap, so a scoped index has to cover that hop too. */
export function summarizeAffected(opts: {
  changedPaths: string[];
  maxDepth?: number | undefined;
  tests: number;
  scannedGraph?: ImportGraph | undefined;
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
  const walk = walkAffected(
    {
      root,
      changedPaths,
      maxDepth,
      goneImporters: scan.byAnchor,
      scannedGraph: opts.scannedGraph,
    },
    () => false,
  );
  // A declared test counts toward the depth only when it is returned:
  // selected by a glob match, present on disk, and within the depth cap.
  const deepest =
    assessment.selected.length > 0 && maxDepth >= 1
      ? Math.max(walk.deepest, 1)
      : walk.deepest;
  const openEnds = openEndWarnings(scan, walk);
  const warnings = [...openEnds, ...readWarnings];
  const db = openReadonlyDb();
  try {
    return {
      tests: opts.tests,
      max_depth_reached: deepest,
      terminated_by: walk.isCut
        ? "depth"
        : openEnds.length > 0
          ? "unresolved"
          : "exhausted",
      coverage: summaryCoverage(readIndexCoverage(db)),
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  } finally {
    closeDb(db, { readonly: true });
  }
}
