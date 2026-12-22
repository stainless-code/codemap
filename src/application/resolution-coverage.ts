import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { ResolverFactory } from "oxc-resolver";
import { z } from "zod";

import type { CodemapDatabase, ImportRow } from "../db";
import { getMeta, setMeta } from "../db";
import { isStylesheet } from "../resolver";
import { getProjectRoot, getTsconfigPath } from "../runtime";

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
 * specifiers count as external. Aliases include those inherited through
 * the configured tsconfig's `extends` chain.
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

/** MCP content-block prefix for out-of-band graph warnings (array payloads). */
export const GRAPH_WARNING_MCP_PREFIX = "@codemap/graph_warning\n";

/** MCP content-block prefix for general warnings that are not about the graph. */
export const WARNING_MCP_PREFIX = "@codemap/warning\n";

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
  pathAliases: readonly string[];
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
  const root = opts.root === undefined ? optionalRuntimeRoot() : opts.root;
  const tsconfigPath =
    opts.tsconfigPath === undefined
      ? optionalRuntimeTsconfig()
      : opts.tsconfigPath;
  const classifier = {
    packageName: root === null ? null : readPackageName(root),
    pathAliases: readTsconfigPathAliases(tsconfigPath),
  };

  const rows = db
    .query<
      Pick<ImportRow, "file_path" | "source" | "resolved_path"> & {
        indexed: number;
      }
    >(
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
    if (row.resolved_path !== null) {
      if (isDependencyInstallPath(row.resolved_path)) {
        external++;
      } else if (row.indexed === 1) {
        resolved++;
      } else {
        notIndexed++;
        increment(notIndexedBySpecifier, row.source);
      }
      continue;
    }
    const isExternal =
      root !== null && isStylesheet(row.file_path)
        ? isExternalCssImport(row.source, join(root, row.file_path))
        : isExternalImportSpecifier(row.source, classifier);
    if (isExternal) {
      external++;
      continue;
    }
    unresolved++;
    increment(unresolvedBySpecifier, row.source);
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
    top_unresolved: topSpecifiers(unresolvedBySpecifier),
    top_not_indexed: topSpecifiers(notIndexedBySpecifier),
  };
}

function increment(counts: Map<string, number>, key: string): void {
  counts.set(key, (counts.get(key) ?? 0) + 1);
}

function topSpecifiers(counts: Map<string, number>): UnresolvedSpecifier[] {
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

const tsconfigSchema = z.object({
  extends: z
    .union([z.string(), z.array(z.string())])
    .optional()
    .catch(undefined),
  compilerOptions: z
    .object({ paths: z.record(z.string(), z.unknown()).optional() })
    .optional(),
});

/** Keys of the effective `compilerOptions.paths` after tsconfig inheritance. */
function readTsconfigPathAliases(tsconfigPath: string | null): string[] {
  return tsconfigPath === null
    ? []
    : (findTsconfigPathAliases(resolve(tsconfigPath), new Set()) ?? []);
}

/** Tolerant tsconfig read; `undefined` when the file is missing or malformed. */
function readTsconfig(
  configPath: string,
): z.infer<typeof tsconfigSchema> | undefined {
  try {
    const parsed = tsconfigSchema.safeParse(
      JSON.parse(
        stripJsonCommentsAndTrailingCommas(readFileSync(configPath, "utf8")),
      ),
    );
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Every config file the resolver reads for `configPath`: the file itself plus
 * each `extends` target, resolved like {@link findTsconfigPathAliases} (which
 * covers relative paths and package-style specifiers). Paths are real paths.
 */
export function resolveTsconfigChain(configPath: string): string[] {
  const chain: string[] = [];
  const seen = new Set<string>();
  const pending = [configPath];
  while (pending.length > 0) {
    const current = pending.pop()!;
    let real: string;
    try {
      real = realpathSync(current);
    } catch {
      real = resolve(current);
    }
    if (seen.has(real)) continue;
    seen.add(real);
    chain.push(real);
    const config = readTsconfig(current);
    if (config === undefined) continue;
    const bases =
      typeof config.extends === "string"
        ? [config.extends]
        : (config.extends ?? []);
    for (const base of bases) {
      const basePath = resolveTsconfigBase(dirname(current), base);
      if (basePath !== undefined) pending.push(basePath);
    }
  }
  return chain;
}

function findTsconfigPathAliases(
  configPath: string,
  active: Set<string>,
): string[] | undefined {
  let identity: string;
  const config = readTsconfig(configPath);
  if (config === undefined) return undefined;
  try {
    identity = realpathSync(configPath);
    if (active.has(identity)) return undefined;
  } catch {
    return undefined;
  }

  // TypeScript replaces the entire paths map, including with an empty map.
  if (config.compilerOptions?.paths !== undefined) {
    return Object.keys(config.compilerOptions.paths);
  }
  const bases =
    typeof config.extends === "string"
      ? [config.extends]
      : (config.extends ?? []);
  active.add(identity);
  try {
    for (const base of bases.toReversed()) {
      const basePath = resolveTsconfigBase(dirname(configPath), base);
      if (basePath === undefined) continue;
      const aliases = findTsconfigPathAliases(basePath, active);
      if (aliases !== undefined) return aliases;
    }
    return undefined;
  } finally {
    active.delete(identity);
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function resolveTsconfigBase(
  directory: string,
  specifier: string,
): string | undefined {
  const base = specifier.replaceAll("\\", "/");
  if (isAbsolute(base) || base.startsWith("./") || base.startsWith("../")) {
    // Like TypeScript: a specifier without `.json` prefers `<path>.json`, so a
    // same-named directory (`./base/`) never shadows `./base.json`.
    const path = resolve(directory, base);
    if (path.endsWith(".json")) return path;
    const withJson = `${path}.json`;
    if (isFile(withJson)) return withJson;
    return isFile(path) ? path : withJson;
  }
  return new ResolverFactory({
    extensions: [".json"],
    mainFields: ["tsconfig"],
    mainFiles: ["tsconfig.json"],
    conditionNames: ["node", "require"],
  }).sync(directory, base).path;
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
  if (matchesPathAlias(source, context.pathAliases)) return false;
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

function matchesPathAlias(
  source: string,
  patterns: readonly string[],
): boolean {
  for (const pattern of patterns) {
    const star = pattern.indexOf("*");
    if (star === -1) {
      if (source === pattern) return true;
      continue;
    }
    const prefix = pattern.slice(0, star);
    const suffix = pattern.slice(star + 1);
    if (
      source.length >= prefix.length + suffix.length &&
      source.startsWith(prefix) &&
      source.endsWith(suffix)
    ) {
      return true;
    }
  }
  return false;
}

/** Tolerant JSONC reader — tsconfig allows comments and trailing commas. */
function stripJsonCommentsAndTrailingCommas(text: string): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    if (inString) {
      out += char;
      if (char === "\\") {
        out += text[i + 1] ?? "";
        i++;
        continue;
      }
      if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      out += char;
      continue;
    }
    if (char === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
      continue;
    }
    if (char === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) {
        i++;
      }
      i++;
      continue;
    }
    out += char;
  }
  return out
    .trimStart()
    .replace(/"(?:\\.|[^"\\])*"|,\s*(?=[}\]])/g, (token) =>
      token.startsWith(",") ? "" : token,
    );
}
