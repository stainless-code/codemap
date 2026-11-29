import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, extname, resolve } from "node:path";

import { projectRelativePathFromResolved } from "../path-containment";
import { getRuntimeModuleResolver } from "../resolver";
import { getCodemapConfig } from "../runtime";
import type { CodemapDatabase } from "../sqlite-db";
import { openCodemapDatabase } from "../sqlite-db";
import { collectFiles, runtimeIndexContext } from "./index-engine";
import type { RecipeParamValues } from "./recipe-params";
import { FILE_ANCHOR_PARAMS, SYMBOL_ANCHOR_PARAMS } from "./recipes-loader";
import type { RecipeAnchor } from "./recipes-loader";

/**
 * The file set a scoped index would need for one recipe run.
 *
 * `mode: "full"` means the recipe cannot be answered from a partial index:
 * either the recipe is anchored on `global`, or the run supplied no anchor
 * value, so the recipe reads the repository whole. Both cases carry no files.
 */
export interface QueryPlan {
  anchor: RecipeAnchor;
  mode: "scoped" | "full";
  files: string[];
  /**
   * Why a `full` plan is full. Not emitted in `--json` — the shape there is
   * exactly `{anchor, mode, files}`.
   */
  fullReason?: "global" | "no-anchor-value" | undefined;
  /** Anchor values dropped: absolute outside the root, or `..` traversal. */
  rejected: string[];
  /** File-anchor targets that are not files in the project. */
  missing: string[];
  /**
   * False when the symbol match came from the text-scan fallback (no index,
   * or an index without the planner tables). Not emitted in `--json`.
   */
  indexed: boolean;
}

export interface BuildQueryPlanOpts {
  anchor: RecipeAnchor;
  /** Resolved recipe params (defaults applied); anchor values live here. */
  params?: RecipeParamValues | undefined;
  /**
   * The recipe SQL. A by-name recipe's answer lives in name-keyed tables
   * (`references`, `calls`, `exports`, …), so the planner scopes on the ones
   * this SQL reads instead of guessing from `symbols` alone.
   */
  sql?: string | undefined;
  /** Test seam: defaults to the runtime config values. */
  root?: string | undefined;
  databasePath?: string | undefined;
}

/** ASCII RS joins `changed_files` (`codemap affected` shape). */
const FILE_LIST_SEPARATOR = "\u001e";

/**
 * Tables holding one row per (file, name) that a by-name recipe answers from.
 * Each contributes the exact file list — no import hop needed — so `symbols`
 * is handled separately as the declaration seed.
 */
const NAME_KEYED_SOURCES: readonly {
  table: string;
  column: string;
  /** Also match a dotted callee suffix (`this.foo` when planning `foo`). */
  dotted?: boolean;
}[] = [
  { table: "references", column: "name" },
  { table: "calls", column: "callee_name", dotted: true },
  { table: "exports", column: "name" },
  { table: "import_specifiers", column: "imported_name" },
  { table: "jsx_elements", column: "component_name" },
];

/**
 * Work out which project files the scoped planner would index for a recipe
 * run. Never indexes, never writes: reads the existing index when present and
 * otherwise falls back to a whole-word text scan over the include set.
 *
 * - `symbol`: files declaring the identifier, plus every file the recipe's
 *   name-keyed tables hold for it, plus one import hop from the declarations.
 * - `file`: the path itself + its imports and importers.
 * - `global`, or no anchor value: `full` — the recipe is never answerable
 *   from a partial index.
 */
export function buildQueryPlan(opts: BuildQueryPlanOpts): QueryPlan {
  if (opts.anchor === "global") {
    return fullPlan("global", "global");
  }
  const root = resolve(opts.root ?? getCodemapConfig().root);
  const databasePath = opts.databasePath ?? getCodemapConfig().databasePath;
  if (opts.anchor === "file") {
    return buildFilePlan(root, databasePath, opts.params);
  }
  return buildSymbolPlan(root, databasePath, opts.params, opts.sql);
}

function buildFilePlan(
  root: string,
  databasePath: string,
  params: RecipeParamValues | undefined,
): QueryPlan {
  const targets: string[] = [];
  const rejected: string[] = [];
  const missing: string[] = [];
  for (const value of fileAnchorValues(params)) {
    const relPath = projectRelativePathFromResolved(root, resolve(root, value));
    if (relPath === null || relPath === "") {
      rejected.push(value);
      continue;
    }
    if (!existsSync(resolve(root, relPath))) {
      missing.push(relPath);
      continue;
    }
    if (!targets.includes(relPath)) targets.push(relPath);
  }
  if (targets.length === 0) {
    return fullPlan("file", "no-anchor-value", { rejected, missing });
  }
  const db = openPlannerIndex(databasePath);
  try {
    const files = new Set(targets);
    if (db !== undefined) {
      addIndexNeighbours(db, files, targets);
    } else {
      addResolverNeighbours(
        root,
        files,
        targets,
        scanImportSpecifiers(root, collectFiles(runtimeIndexContext())),
      );
    }
    return {
      anchor: "file",
      mode: "scoped",
      files: [...files].sort(),
      rejected,
      missing,
      indexed: db !== undefined,
    };
  } finally {
    db?.close();
  }
}

function buildSymbolPlan(
  root: string,
  databasePath: string,
  params: RecipeParamValues | undefined,
  sql: string | undefined,
): QueryPlan {
  const names = symbolAnchorValues(params);
  if (names.length === 0) {
    return fullPlan("symbol", "no-anchor-value");
  }
  const db = openPlannerIndex(databasePath);
  try {
    if (db !== undefined) {
      const declarations = symbolFilesFromIndex(db, names);
      const files = new Set(declarations);
      for (const file of nameKeyedFilesFromIndex(db, names, sql)) {
        files.add(file);
      }
      // One hop out from where the identifier is declared; the name-keyed
      // tables already list every file that mentions it, so hopping from
      // those too would only pull in unrelated neighbours of call sites.
      addIndexNeighbours(db, files, [...declarations]);
      return {
        anchor: "symbol",
        mode: "scoped",
        files: [...files].sort(),
        rejected: [],
        missing: [],
        indexed: true,
      };
    }
  } finally {
    db?.close();
  }
  const scan = scanIncludeSet(root, collectFiles(runtimeIndexContext()), names);
  const files = new Set(scan.matched);
  addResolverNeighbours(root, files, [...files], scan.specifierIndex);
  return {
    anchor: "symbol",
    mode: "scoped",
    files: [...files].sort(),
    rejected: [],
    missing: [],
    indexed: false,
  };
}

function fullPlan(
  anchor: RecipeAnchor,
  fullReason: "global" | "no-anchor-value",
  extra?: { rejected?: string[]; missing?: string[] },
): QueryPlan {
  return {
    anchor,
    mode: "full",
    files: [],
    fullReason,
    rejected: extra?.rejected ?? [],
    missing: extra?.missing ?? [],
    indexed: false,
  };
}

/**
 * Values to scope a `symbol` plan on, in declaration order. A dotted callee
 * (`Date.now`, `this.foo`) scopes on its last segment — the identifier a text
 * search or symbol row actually carries. An empty segment (`foo.`) falls back
 * to the last one that is present instead of planning the empty pattern that
 * matches every file.
 */
export function symbolAnchorValues(
  params: RecipeParamValues | undefined,
): string[] {
  const values: string[] = [];
  for (const [name, value] of Object.entries(params ?? {})) {
    if (!SYMBOL_ANCHOR_PARAMS.has(name)) continue;
    const segments = String(value)
      .split(".")
      .map((segment) => segment.trim())
      .filter((segment) => segment.length > 0);
    const segment = segments.at(-1);
    if (segment === undefined) continue;
    if (!values.includes(segment)) values.push(segment);
  }
  return values;
}

/** File paths to scope a `file` plan on (RS/newline lists supported). */
export function fileAnchorValues(
  params: RecipeParamValues | undefined,
): string[] {
  const values: string[] = [];
  for (const [name, value] of Object.entries(params ?? {})) {
    if (!FILE_ANCHOR_PARAMS.has(name)) continue;
    for (const part of String(value).split(
      new RegExp(`[${FILE_LIST_SEPARATOR}\\r\\n]`),
    )) {
      const path = part.trim();
      if (path.length > 0 && !values.includes(path)) values.push(path);
    }
  }
  return values;
}

/**
 * Open the existing index read-only, or `undefined` when there is none (or it
 * predates the planner tables). A plan must never create or migrate a DB, and
 * a failed probe must not leave its connection open.
 */
function openPlannerIndex(databasePath: string): CodemapDatabase | undefined {
  if (!existsSync(databasePath)) return undefined;
  let db: CodemapDatabase | undefined;
  try {
    if (!statSync(databasePath).isFile()) return undefined;
    db = openCodemapDatabase(databasePath, true);
    const tables = db
      .query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('symbols', 'dependencies')",
      )
      .all()
      .map((row) => row.name);
    if (!tables.includes("symbols") || !tables.includes("dependencies")) {
      closeQuietly(db);
      return undefined;
    }
    const open = db;
    // Hand the handle to the caller before leaving the guarded block, so a
    // later throw cannot close a connection that is still in use.
    db = undefined;
    return open;
  } catch {
    closeQuietly(db);
    return undefined;
  }
}

function closeQuietly(db: CodemapDatabase | undefined): void {
  try {
    db?.close();
  } catch {
    // A handle that already failed is not the planner's problem.
  }
}

/** Files that declare any of `names`, straight from the existing index. */
function symbolFilesFromIndex(
  db: CodemapDatabase,
  names: readonly string[],
): Set<string> {
  const files = new Set<string>();
  if (names.length === 0) return files;
  for (const name of names) {
    const rows = db
      .query<{ file_path: string }>(
        "SELECT DISTINCT file_path FROM symbols WHERE name = ?",
      )
      .all(name);
    for (const row of rows) files.add(row.file_path);
  }
  return files;
}

/**
 * Files a by-name recipe reads for `names`, limited to the name-keyed tables
 * its SQL actually reads. Without that SQL the declarations are the only
 * known scope, so this contributes nothing.
 */
function nameKeyedFilesFromIndex(
  db: CodemapDatabase,
  names: readonly string[],
  sql: string | undefined,
): Set<string> {
  const files = new Set<string>();
  if (sql === undefined) return files;
  const sources = NAME_KEYED_SOURCES.filter((source) =>
    readsTable(sql, source.table),
  );
  for (const name of names) {
    for (const source of sources) {
      const exact = db
        .query<{ file_path: string }>(
          `SELECT DISTINCT file_path FROM "${source.table}" WHERE ${source.column} = ?`,
        )
        .all(name);
      for (const row of exact) files.add(row.file_path);
      if (source.dotted === true) {
        const dotted = db
          .query<{ file_path: string }>(
            `SELECT DISTINCT file_path FROM "${source.table}" WHERE ${source.column} LIKE ?`,
          )
          .all(`%.${name}`);
        for (const row of dotted) files.add(row.file_path);
      }
    }
  }
  return files;
}

/** `true` when `sql` reads `table` in a FROM or JOIN clause. */
function readsTable(sql: string, table: string): boolean {
  return new RegExp(`\\b(?:from|join)\\s+"?${table}"?\\b`, "i").test(sql);
}

/** One import hop out from `targets`, using persisted `dependencies` edges. */
function addIndexNeighbours(
  db: CodemapDatabase,
  files: Set<string>,
  targets: readonly string[],
): void {
  for (const chunk of chunked(targets, 500)) {
    const placeholders = chunk.map(() => "?").join(", ");
    const importees = db
      .query<{ to_path: string }>(
        `SELECT DISTINCT to_path FROM dependencies WHERE from_path IN (${placeholders})`,
      )
      .all(...chunk);
    const importers = db
      .query<{ from_path: string }>(
        `SELECT DISTINCT from_path FROM dependencies WHERE to_path IN (${placeholders})`,
      )
      .all(...chunk);
    for (const row of importees) files.add(row.to_path);
    for (const row of importers) files.add(row.from_path);
  }
}

interface IncludeScan {
  /** Files matching at least one whole-word identifier pattern. */
  matched: Set<string>;
  /** Static import specifiers per include file, from the same single read. */
  specifierIndex: Map<string, string[]>;
}

/**
 * One pass over the include set: whole-word identifier match and import
 * specifiers per file. Both fallback paths need both, and reading the tree
 * twice would cost what `--print-plan` exists to preview.
 */
function scanIncludeSet(
  root: string,
  includeFiles: readonly string[],
  names: readonly string[],
): IncludeScan {
  const patterns = names.map(
    (name) => new RegExp(`(?<![\\w$])${escapeRegExp(name)}(?![\\w$])`, "u"),
  );
  const matched = new Set<string>();
  const specifierIndex = new Map<string, string[]>();
  for (const relPath of includeFiles) {
    const source = readTextFile(root, relPath);
    if (source === undefined) continue;
    specifierIndex.set(relPath, importSpecifiers(source));
    if (patterns.some((pattern) => pattern.test(source))) matched.add(relPath);
  }
  return { matched, specifierIndex };
}

/** Import specifiers for every include file — the file-anchor fallback. */
function scanImportSpecifiers(
  root: string,
  includeFiles: readonly string[],
): Map<string, string[]> {
  return scanIncludeSet(root, includeFiles, []).specifierIndex;
}

/** Matches static/re-export `from "…"`, bare `import "…"`, `import("…")`, `require("…")`. */
const SPECIFIER_PATTERN =
  /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)["']([^"'\r\n]+)["']/g;

function importSpecifiers(source: string): string[] {
  const out: string[] = [];
  for (const match of source.matchAll(SPECIFIER_PATTERN)) {
    const specifier = match[1];
    if (specifier !== undefined) out.push(specifier);
  }
  return out;
}

/**
 * One hop out without an index: resolve the targets' import specifiers
 * forward, and find importers among the scanned specifiers that the resolver
 * then confirms. The prefilter only skips what cannot name the target: a
 * relative specifier must mention a target's file or directory stem, while a
 * bare specifier may be a `tsconfig` `paths` alias (`@auth` →
 * `src/auth/session.ts`) or a package-map entry, so it always resolves.
 */
function addResolverNeighbours(
  root: string,
  files: Set<string>,
  targets: readonly string[],
  specifierIndex: ReadonlyMap<string, readonly string[]>,
): void {
  if (targets.length === 0) return;
  const resolver = getRuntimeModuleResolver();
  const resolved = new ResolutionCache();

  for (const target of targets) {
    const absolute = resolve(root, target);
    for (const specifier of specifiersOf(root, target, specifierIndex)) {
      const path = resolved.resolve(resolver, absolute, specifier);
      if (path !== null && specifierIndex.has(path)) files.add(path);
    }
  }

  const targetSet = new Set(targets);
  const hints = candidateHints(targets);
  for (const [candidate, specifiers] of specifierIndex) {
    if (targetSet.has(candidate)) continue;
    const absolute = resolve(root, candidate);
    for (const specifier of specifiers) {
      if (!isImportCandidate(specifier, hints)) continue;
      const path = resolved.resolve(resolver, absolute, specifier);
      if (path !== null && targetSet.has(path)) {
        files.add(candidate);
        break;
      }
    }
  }
}

/** Specifiers of `relPath`, read on demand when it is not in the scan. */
function specifiersOf(
  root: string,
  relPath: string,
  specifierIndex: ReadonlyMap<string, readonly string[]>,
): readonly string[] {
  const indexed = specifierIndex.get(relPath);
  if (indexed !== undefined) return indexed;
  const source = readTextFile(root, relPath);
  return source === undefined ? [] : importSpecifiers(source);
}

/**
 * Name fragments a resolving specifier could carry for one of `targets`: the
 * file's own stem, and its directory name (for `./auth` → `auth/index.ts`).
 */
function candidateHints(targets: readonly string[]): ReadonlySet<string> {
  const hints = new Set<string>();
  for (const target of targets) {
    const stem = basename(target, extname(target));
    if (stem.length > 0) hints.add(stem);
    const directory = basename(dirname(target));
    if (directory.length > 0) hints.add(directory);
  }
  return hints;
}

function isImportCandidate(
  specifier: string,
  hints: ReadonlySet<string>,
): boolean {
  // Relative specifiers name the target path directly; anything else may be
  // an alias or a package map the resolver still has to confirm.
  if (!specifier.startsWith("./") && !specifier.startsWith("../")) return true;
  for (const hint of hints) {
    if (specifier.includes(hint)) return true;
  }
  return false;
}

/** Resolution memo keyed by importer directory + specifier. */
class ResolutionCache {
  private readonly cache = new Map<string, string | null>();

  resolve(
    resolver: ReturnType<typeof getRuntimeModuleResolver>,
    absoluteImporter: string,
    specifier: string,
  ): string | null {
    const key = `${dirname(absoluteImporter)}\u0000${specifier}`;
    const cached = this.cache.get(key);
    if (cached !== undefined) return cached;
    const resolved = resolver.resolveModuleSpecifier(
      absoluteImporter,
      specifier,
    );
    this.cache.set(key, resolved);
    return resolved;
  }
}

function readTextFile(root: string, relPath: string): string | undefined {
  try {
    return readFileSync(resolve(root, relPath), "utf8");
  } catch {
    return undefined;
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function chunked<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}
