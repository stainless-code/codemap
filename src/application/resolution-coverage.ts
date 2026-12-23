import { existsSync, readFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";

import type { CodemapDatabase, ImportRow } from "../db";
import { getMeta, setMeta } from "../db";
import { isStylesheet } from "../resolver";
import { getProjectRoot, getTsconfigPath } from "../runtime";
import { createTsconfigReader } from "../tsconfig";
import { createOwnPackages, packageNameOfSpecifier } from "./own-packages";

/**
 * Import resolution coverage — how much of the dependency graph the index
 * could actually resolve. Graph features (`impact`, `trace`, `affected`,
 * `fan-in`) silently degrade to empty results when imports fail to resolve,
 * so the counts and the top unresolved specifiers are surfaced after indexing,
 * in `context` / index freshness, and as a warning on empty graph results.
 *
 * The resolver records the target path before checking whether it is indexed.
 * Join that path to `files` to count graph-resolvable imports. Targets in
 * `node_modules` are external. Other in-root targets missing from the index
 * count as `not_indexed`.
 *
 * When a path is absent, relative and absolute paths, `#` subpaths, tsconfig
 * aliases, and package self-references count as unresolved. Other bare
 * specifiers count as external. Aliases are the `paths` of the configured
 * tsconfig, or of every tsconfig above the importing file.
 *
 * In a stylesheet, only relative and root paths count as unresolved, and a
 * missing `a.css` unless a package with that name is installed. CSS knows no
 * aliases and no self-references.
 */

export interface UnresolvedSpecifier {
  specifier: string;
  count: number;
}

export interface ResolutionCoverage {
  /** Total `imports` rows inspected. */
  total: number;
  /** Rows that resolved to an indexed local file. */
  resolved: number;
  /** Bare specifiers expected outside the project, or targets under `node_modules`. */
  external: number;
  /** Local specifiers that resolved to a root path outside the indexed set. */
  not_indexed: number;
  /** Local specifiers (relative / alias / self-reference) that failed to resolve. */
  unresolved: number;
  /** `(unresolved + not_indexed) / (resolved + unresolved + not_indexed)`, rounded to 3 decimals; 0 when no local candidates. */
  unresolved_ratio: number;
  /** Highest-count unresolved specifiers, `count` desc then `specifier` asc. */
  top_unresolved: UnresolvedSpecifier[];
  /** Highest-count not-indexed specifiers, same ordering. */
  top_not_indexed: UnresolvedSpecifier[];
}

export interface ResolutionCoverageContext {
  /** Project root used to read `package.json` (defaults to runtime config). */
  root?: string | null;
  /** tsconfig used for path-alias classification (defaults to runtime config). */
  tsconfigPath?: string | null;
}

/** `meta` key holding the JSON snapshot written at the end of every index run. */
export const RESOLUTION_COVERAGE_META_KEY = "resolution_coverage";

/** How many unresolved specifiers the summary retains. */
export const TOP_UNRESOLVED_LIMIT = 5;

/**
 * Empty graph results warn once this share of local specifiers failed to
 * resolve. 20% is where a graph walk stops being representative: below it the
 * usual causes are one-off generated/conditional files, above it whole
 * directories are missing from `dependencies` / `calls`. A single miss on a
 * tiny repo should not warn, hence the denominator floor.
 */
export const GRAPH_UNRESOLVED_RATIO_WARNING_THRESHOLD = 0.2;

/** Minimum local specifiers before the ratio is considered meaningful. */
export const GRAPH_UNRESOLVED_MIN_LOCAL_SPECIFIERS = 5;

interface SpecifierClassifierContext {
  packageName: string | null;
  isAlias: (source: string) => boolean;
}

/**
 * Compute coverage from the existing `imports` rows joined to `files` — no
 * new table, no resolver changes. `resolved_path` alone over-counts: the
 * resolver records it before checking whether the target is indexed.
 */
export function computeResolutionCoverage(
  db: CodemapDatabase,
  opts: ResolutionCoverageContext = {},
): ResolutionCoverage {
  const isExternal = createExternalImportCheck(opts);

  const rows = db
    .query<ImportTarget & { indexed: number }>(
      `SELECT i.file_path AS file_path, i.source AS source,
              i.resolved_path AS resolved_path,
              CASE WHEN f.path IS NULL THEN 0 ELSE 1 END AS indexed
         FROM imports i
         LEFT JOIN files f ON f.path = i.resolved_path`,
    )
    .all();

  let resolved = 0;
  let external = 0;
  let notIndexed = 0;
  let unresolved = 0;
  const unresolvedBySpecifier = new Map<string, number>();
  const notIndexedBySpecifier = new Map<string, number>();

  for (const row of rows) {
    if (isExternal(row)) {
      external++;
    } else if (row.resolved_path === null) {
      unresolved++;
      increment(unresolvedBySpecifier, row.source);
    } else if (row.indexed === 1) {
      resolved++;
    } else {
      notIndexed++;
      increment(notIndexedBySpecifier, row.source);
    }
  }

  const local = resolved + unresolved + notIndexed;
  return {
    total: rows.length,
    resolved,
    external,
    not_indexed: notIndexed,
    unresolved,
    unresolved_ratio:
      local === 0
        ? 0
        : Math.round(((unresolved + notIndexed) / local) * 1000) / 1000,
    top_unresolved: topCounts(unresolvedBySpecifier),
    top_not_indexed: topCounts(notIndexedBySpecifier),
  };
}

type ImportTarget = Pick<ImportRow, "file_path" | "source" | "resolved_path">;

/** Tells whether an import counts as external, by the rules above. */
function createExternalImportCheck(
  opts: ResolutionCoverageContext,
): (row: ImportTarget) => boolean {
  const root = opts.root === undefined ? optionalRuntimeRoot() : opts.root;
  const tsconfigPath =
    opts.tsconfigPath === undefined
      ? optionalRuntimeTsconfig()
      : opts.tsconfigPath;
  const packageName = root === null ? null : readPackageName(root);
  const tsconfigs = createTsconfigReader(tsconfigPath);

  return ({ file_path, source, resolved_path }) => {
    if (resolved_path !== null) return isDependencyInstallPath(resolved_path);
    return root !== null && isStylesheet(file_path)
      ? isExternalCssImport(source, join(root, file_path))
      : isExternalImportSpecifier(source, {
          packageName,
          isAlias: (specifier) =>
            tsconfigs.isAlias(join(root ?? "", file_path), specifier),
        });
  };
}

/**
 * Tells whether an import surely leads to a library: it is external, and no
 * package of the project has that name. An own package that isn't installed
 * looks like a library otherwise.
 */
export function createLibraryImportCheck(
  db: CodemapDatabase,
  opts: ResolutionCoverageContext = {},
): (row: ImportTarget) => boolean {
  const root = opts.root === undefined ? optionalRuntimeRoot() : opts.root;
  const isExternal = createExternalImportCheck(opts);
  let ownNames: ReadonlySet<string> | undefined;
  return (row) => {
    if (!isExternal(row)) return false;
    ownNames ??= root === null ? new Set() : ownPackageNames(db, root);
    return !ownNames.has(packageNameOfSpecifier(row.source));
  };
}

/** Names of the packages that hold an indexed file. */
function ownPackageNames(db: CodemapDatabase, root: string): Set<string> {
  const { packagesAround } = createOwnPackages(root);
  const folders = new Set(
    db
      .query<{ path: string }>("SELECT path FROM files")
      .all()
      .map(({ path }) => posix.dirname(path)),
  );
  return new Set(
    [...folders].flatMap((folder) =>
      packagesAround(folder).map(({ name }) => name),
    ),
  );
}

/** The most frequent specifiers, `count` desc then `specifier` asc. */
export function topSpecifiers(
  specifiers: Iterable<string>,
): UnresolvedSpecifier[] {
  const counts = new Map<string, number>();
  for (const specifier of specifiers) increment(counts, specifier);
  return topCounts(counts);
}

function increment(counts: Map<string, number>, key: string): void {
  counts.set(key, (counts.get(key) ?? 0) + 1);
}

function topCounts(counts: Map<string, number>): UnresolvedSpecifier[] {
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, TOP_UNRESOLVED_LIMIT)
    .map(([specifier, count]) => ({ specifier, count }));
}

/** Installed-package targets live outside the local graph even under the root. */
function isDependencyInstallPath(relativePath: string): boolean {
  return /(^|\/)node_modules\//.test(relativePath);
}

/**
 * Read the snapshot persisted by the last index run; fall back to computing
 * from the live rows (pre-upgrade index, or a schema that predates the key).
 */
export function readResolutionCoverage(
  db: CodemapDatabase,
  opts: ResolutionCoverageContext = {},
): ResolutionCoverage {
  const stored = getMeta(db, RESOLUTION_COVERAGE_META_KEY);
  if (stored !== undefined && stored !== "") {
    const parsed = parseResolutionCoverage(stored);
    if (parsed !== null) return parsed;
  }
  return computeResolutionCoverage(db, opts);
}

/** Persist the snapshot into `meta` so freshness reads stay cheap. */
export function persistResolutionCoverage(
  db: CodemapDatabase,
  coverage: ResolutionCoverage,
): void {
  setMeta(db, RESOLUTION_COVERAGE_META_KEY, JSON.stringify(coverage));
}

/**
 * Warning to attach to an empty `impact` / `affected` / `trace` result when
 * the index's unresolved ratio is high enough to explain it. `null` keeps the
 * payload unchanged on healthy graphs.
 */
export function graphEmptyWarning(
  coverage: ResolutionCoverage | null,
): string | null {
  if (coverage === null) return null;
  const local = coverage.resolved + coverage.unresolved + coverage.not_indexed;
  if (local < GRAPH_UNRESOLVED_MIN_LOCAL_SPECIFIERS) return null;
  if (coverage.unresolved_ratio < GRAPH_UNRESOLVED_RATIO_WARNING_THRESHOLD) {
    return null;
  }
  const percent = Math.round(coverage.unresolved_ratio * 100);
  const failed = coverage.unresolved + coverage.not_indexed;
  const top = [...coverage.top_unresolved, ...coverage.top_not_indexed]
    .slice(0, 3)
    .map((row) => `${row.specifier} (${row.count})`)
    .join(", ");
  const topSuffix = top.length > 0 ? `; top: ${top}` : "";
  return `Graph result is empty, but ${failed} of ${local} local import specifiers (${percent}%) do not produce dependency edges in this index (unresolved: ${coverage.unresolved}, not indexed: ${coverage.not_indexed})${topSuffix}. Fix tsconfig \`paths\`/\`include\` or the import paths, then run \`codemap --full\` to rebuild graph edges.`;
}

function parseResolutionCoverage(value: string): ResolutionCoverage | null {
  try {
    const parsed = JSON.parse(value) as Partial<ResolutionCoverage>;
    if (
      typeof parsed.total !== "number" ||
      typeof parsed.resolved !== "number" ||
      typeof parsed.external !== "number" ||
      typeof parsed.not_indexed !== "number" ||
      typeof parsed.unresolved !== "number" ||
      typeof parsed.unresolved_ratio !== "number" ||
      !Array.isArray(parsed.top_unresolved) ||
      !Array.isArray(parsed.top_not_indexed)
    ) {
      return null;
    }
    return {
      total: parsed.total,
      resolved: parsed.resolved,
      external: parsed.external,
      not_indexed: parsed.not_indexed,
      unresolved: parsed.unresolved,
      unresolved_ratio: parsed.unresolved_ratio,
      top_unresolved: parseSpecifierRows(parsed.top_unresolved),
      top_not_indexed: parseSpecifierRows(parsed.top_not_indexed),
    };
  } catch {
    return null;
  }
}

function parseSpecifierRows(value: unknown[]): UnresolvedSpecifier[] {
  return value.filter(
    (row): row is UnresolvedSpecifier =>
      row !== null &&
      typeof row === "object" &&
      "specifier" in row &&
      typeof row.specifier === "string" &&
      "count" in row &&
      typeof row.count === "number",
  );
}

function optionalRuntimeRoot(): string | null {
  try {
    return getProjectRoot();
  } catch {
    return null;
  }
}

function optionalRuntimeTsconfig(): string | null {
  try {
    return getTsconfigPath();
  } catch {
    return null;
  }
}

function readPackageName(root: string): string | null {
  try {
    const parsed = JSON.parse(
      readFileSync(join(root, "package.json"), "utf8"),
    ) as { name?: unknown };
    return typeof parsed.name === "string" && parsed.name.length > 0
      ? parsed.name
      : null;
  } catch {
    return null;
  }
}

/**
 * Classify one specifier as external. Pure — exported for tests and reuse by
 * callers that already have the classifier context.
 */
export function isExternalImportSpecifier(
  source: string,
  context: SpecifierClassifierContext,
): boolean {
  if (source.length === 0) return false;
  if (source.startsWith(".") || source.startsWith("/")) return false;
  // Windows drive-letter paths.
  if (/^[A-Za-z]:[\\/]/.test(source)) return false;
  // Node package-imports subpaths must resolve inside the package.
  if (source.startsWith("#")) return false;
  // URL schemes: node:, bun:, data:, https:, ...
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(source)) return true;
  if (context.isAlias(source)) return false;
  const name = context.packageName;
  if (name !== null && (source === name || source.startsWith(`${name}/`))) {
    return false;
  }
  return true;
}

function isExternalCssImport(source: string, importerPath: string): boolean {
  const bareFile = /^([^@/#~:?]+\.css)(?:[?#]|$)/i.exec(source)?.[1];
  return bareFile === undefined
    ? !/^(?:\.|\/(?!\/))/.test(source)
    : isInstalledPackage(bareFile, dirname(importerPath));
}

function isInstalledPackage(name: string, directory: string): boolean {
  if (existsSync(join(directory, "node_modules", name))) return true;
  const parent = dirname(directory);
  return parent !== directory && isInstalledPackage(name, parent);
}
