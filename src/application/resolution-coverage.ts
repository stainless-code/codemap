import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { CodemapDatabase } from "../db";
import { getMeta, setMeta } from "../db";
import { getProjectRoot, getTsconfigPath } from "../runtime";

/**
 * Import resolution coverage — how much of the dependency graph the index
 * could actually resolve. Graph features (`impact`, `trace`, `affected`,
 * `fan-in`) silently degrade to empty results when imports fail to resolve,
 * so the counts and the top unresolved specifiers are surfaced after indexing,
 * in `context` / index freshness, and as a warning on empty graph results.
 *
 * Classification (every `imports` row with `resolved_path IS NULL`):
 *
 * - **external** — a bare specifier that is not a project-local reference:
 *   not relative (`./`, `../`), not absolute (`/`), not a Node subpath import
 *   (`#...`), not a configured tsconfig `compilerOptions.paths` alias, and
 *   not the `package.json` self-reference (`name` or `name/...`). Node/Bun
 *   builtins (`node:fs`), URL schemes, and installed/uninstalled packages land
 *   here. Path aliases are read from the configured tsconfig only — aliases
 *   inherited through `extends` are not inspected, which can under-count
 *   unresolved alias misses but never produces a false alarm.
 * - **unresolved** — everything else: relative/absolute specifiers, `#`
 *   subpath imports, tsconfig aliases, and package self-references that the
 *   resolver could not map to an indexed file.
 *
 * `resolved` counts rows with a non-null `resolved_path`. `unresolved_ratio`
 * is `unresolved / (resolved + unresolved)` — external imports are expected
 * not to resolve and stay out of the denominator.
 */

export interface UnresolvedSpecifier {
  specifier: string;
  count: number;
}

export interface ResolutionCoverage {
  /** Total `imports` rows inspected. */
  total: number;
  /** Rows with a `resolved_path` pointing at an indexed file. */
  resolved: number;
  /** Bare specifiers that are expected to live outside the project. */
  external: number;
  /** Local specifiers (relative / alias / self-reference) that failed. */
  unresolved: number;
  /** `unresolved / (resolved + unresolved)`, rounded to 3 decimals; 0 when no local candidates. */
  unresolved_ratio: number;
  /** Highest-count unresolved specifiers, `count` desc then `specifier` asc. */
  top_unresolved: UnresolvedSpecifier[];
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
 * Compute coverage from the existing `imports` rows — no new table, no
 * resolver changes. Reads `source` + `resolved_path` for every import.
 */
export function computeResolutionCoverage(
  db: CodemapDatabase,
  opts: ResolutionCoverageContext = {},
): ResolutionCoverage {
  const root = opts.root ?? optionalRuntimeRoot();
  const tsconfigPath = opts.tsconfigPath ?? optionalRuntimeTsconfig();
  const classifier = {
    packageName: root === null ? null : readPackageName(root),
    pathAliases: readTsconfigPathAliases(tsconfigPath),
  };

  const rows = db
    .query<{ source: string; resolved_path: string | null }>(
      "SELECT source, resolved_path FROM imports",
    )
    .all();

  let resolved = 0;
  let external = 0;
  let unresolved = 0;
  const unresolvedBySpecifier = new Map<string, number>();

  for (const row of rows) {
    if (row.resolved_path !== null) {
      resolved++;
      continue;
    }
    if (isExternalImportSpecifier(row.source, classifier)) {
      external++;
      continue;
    }
    unresolved++;
    unresolvedBySpecifier.set(
      row.source,
      (unresolvedBySpecifier.get(row.source) ?? 0) + 1,
    );
  }

  const local = resolved + unresolved;
  const topUnresolved = [...unresolvedBySpecifier.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, TOP_UNRESOLVED_LIMIT)
    .map(([specifier, count]) => ({ specifier, count }));

  return {
    total: rows.length,
    resolved,
    external,
    unresolved,
    unresolved_ratio:
      local === 0 ? 0 : Math.round((unresolved / local) * 1000) / 1000,
    top_unresolved: topUnresolved,
  };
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
  const local = coverage.resolved + coverage.unresolved;
  if (local < GRAPH_UNRESOLVED_MIN_LOCAL_SPECIFIERS) return null;
  if (coverage.unresolved_ratio < GRAPH_UNRESOLVED_RATIO_WARNING_THRESHOLD) {
    return null;
  }
  const percent = Math.round(coverage.unresolved_ratio * 100);
  const top = coverage.top_unresolved
    .slice(0, 3)
    .map((row) => `${row.specifier} (${row.count})`)
    .join(", ");
  const topSuffix = top.length > 0 ? `; top unresolved: ${top}` : "";
  return `Graph result is empty, but ${coverage.unresolved} of ${local} local import specifiers (${percent}%) are unresolved in this index${topSuffix}. Fix tsconfig \`paths\`/\`include\` or the import paths, then run \`codemap --full\` to rebuild graph edges.`;
}

function parseResolutionCoverage(value: string): ResolutionCoverage | null {
  try {
    const parsed = JSON.parse(value) as Partial<ResolutionCoverage>;
    if (
      typeof parsed.total !== "number" ||
      typeof parsed.resolved !== "number" ||
      typeof parsed.external !== "number" ||
      typeof parsed.unresolved !== "number" ||
      typeof parsed.unresolved_ratio !== "number" ||
      !Array.isArray(parsed.top_unresolved)
    ) {
      return null;
    }
    return {
      total: parsed.total,
      resolved: parsed.resolved,
      external: parsed.external,
      unresolved: parsed.unresolved,
      unresolved_ratio: parsed.unresolved_ratio,
      top_unresolved: parsed.top_unresolved.filter(
        (row): row is UnresolvedSpecifier =>
          row !== null &&
          typeof row === "object" &&
          typeof (row as UnresolvedSpecifier).specifier === "string" &&
          typeof (row as UnresolvedSpecifier).count === "number",
      ),
    };
  } catch {
    return null;
  }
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

/** Keys of `compilerOptions.paths` from the configured tsconfig (no `extends` walk). */
function readTsconfigPathAliases(tsconfigPath: string | null): string[] {
  if (tsconfigPath === null) return [];
  try {
    const parsed = JSON.parse(
      stripJsonCommentsAndTrailingCommas(readFileSync(tsconfigPath, "utf8")),
    ) as { compilerOptions?: { paths?: Record<string, unknown> } };
    return Object.keys(parsed.compilerOptions?.paths ?? {});
  } catch {
    return [];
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
  if (matchesPathAlias(source, context.pathAliases)) return false;
  const name = context.packageName;
  if (name !== null && (source === name || source.startsWith(`${name}/`))) {
    return false;
  }
  return true;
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
  return out.replace(/,\s*([}\]])/g, "$1");
}
