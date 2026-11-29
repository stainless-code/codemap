import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, extname, relative, resolve, sep } from "node:path";

import { getRuntimeModuleResolver } from "../resolver";
import { getCodemapConfig } from "../runtime";
import type { CodemapDatabase } from "../sqlite-db";
import { openCodemapDatabase } from "../sqlite-db";
import { collectFiles, runtimeIndexContext } from "./index-engine";
import type { RecipeParamValues } from "./recipe-params";
import { FILE_ANCHOR_PARAMS, SYMBOL_ANCHOR_PARAMS } from "./recipes-loader";
import type { RecipeAnchor } from "./recipes-loader";

/**
 * The file set a scoped index would need for one recipe run. `global`
 * recipes answer only from a complete index, so they carry `mode: "full"`
 * and no files.
 */
export interface QueryPlan {
  anchor: RecipeAnchor;
  mode: "scoped" | "full";
  files: string[];
  /**
   * False when the symbol match came from the text-scan fallback (no index,
   * or an index without the planner tables). Not emitted in `--json` — the
   * shape there is exactly `{anchor, mode, files}`.
   */
  indexed: boolean;
}

export interface BuildQueryPlanOpts {
  anchor: RecipeAnchor;
  /** Resolved recipe params (defaults applied); anchor values live here. */
  params?: RecipeParamValues | undefined;
  /** Test seam: defaults to the runtime config values. */
  root?: string | undefined;
  databasePath?: string | undefined;
}

/** ASCII RS joins `changed_files` (`codemap affected` shape). */
const FILE_LIST_SEPARATOR = "\u001e";

/**
 * Work out which project files the scoped planner would index for a recipe
 * run. Never indexes, never writes: reads the existing index when present and
 * otherwise falls back to a whole-word text scan over the include set.
 *
 * - `symbol`: files declaring the identifier + their imports/importers (one hop).
 * - `file`: the path itself + its imports and importers.
 * - `global`: `full` — the recipe is never answerable from a partial index.
 */
export function buildQueryPlan(opts: BuildQueryPlanOpts): QueryPlan {
  if (opts.anchor === "global") {
    return { anchor: "global", mode: "full", files: [], indexed: false };
  }
  const root = resolve(opts.root ?? getCodemapConfig().root);
  const databasePath = opts.databasePath ?? getCodemapConfig().databasePath;
  if (opts.anchor === "file") {
    const targets = fileAnchorValues(opts.params).map((value) =>
      toProjectRelative(root, value),
    );
    const db = openPlannerIndex(databasePath);
    try {
      const files = new Set(targets);
      if (db !== undefined) {
        addIndexNeighbours(db, files, targets);
      } else {
        addResolverNeighbours(root, files, targets);
      }
      return {
        anchor: "file",
        mode: "scoped",
        files: [...files].sort(),
        indexed: db !== undefined,
      };
    } finally {
      db?.close();
    }
  }

  const symbolValues = symbolAnchorValues(opts.params);
  const db = openPlannerIndex(databasePath);
  try {
    if (db !== undefined) {
      const files = symbolFilesFromIndex(db, symbolValues);
      addIndexNeighbours(db, files, [...files]);
      return {
        anchor: "symbol",
        mode: "scoped",
        files: [...files].sort(),
        indexed: true,
      };
    }
  } finally {
    db?.close();
  }
  const includeFiles = collectFiles(runtimeIndexContext());
  const files = symbolFilesFromTextScan(root, includeFiles, symbolValues);
  addResolverNeighbours(root, files, [...files], includeFiles);
  return {
    anchor: "symbol",
    mode: "scoped",
    files: [...files].sort(),
    indexed: false,
  };
}

/**
 * Values to scope a `symbol` plan on, in declaration order. A dotted callee
 * (`Date.now`, `this.foo`) scopes on its last segment — the identifier a text
 * search or symbol row actually carries.
 */
export function symbolAnchorValues(
  params: RecipeParamValues | undefined,
): string[] {
  const values: string[] = [];
  for (const [name, value] of Object.entries(params ?? {})) {
    if (!SYMBOL_ANCHOR_PARAMS.has(name)) continue;
    const text = String(value).trim();
    if (text.length === 0) continue;
    const segment = text.split(".").at(-1) ?? text;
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

/** Normalize an absolute or root-relative path to the project-relative form. */
function toProjectRelative(root: string, path: string): string {
  const absolute = resolve(root, path);
  const rel = relative(root, absolute);
  if (rel === "" || rel.startsWith("..")) return path;
  return rel.split(sep).join("/");
}

/**
 * Open the existing index read-only, or `undefined` when there is none (or it
 * predates the planner tables). A plan must never create or migrate a DB.
 */
function openPlannerIndex(databasePath: string): CodemapDatabase | undefined {
  if (!existsSync(databasePath)) return undefined;
  try {
    if (!statSync(databasePath).isFile()) return undefined;
    const db = openCodemapDatabase(databasePath, true);
    const tables = db
      .query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('symbols', 'dependencies')",
      )
      .all()
      .map((row) => row.name);
    if (!tables.includes("symbols") || !tables.includes("dependencies")) {
      db.close();
      return undefined;
    }
    return db;
  } catch {
    return undefined;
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

/**
 * Whole-word text scan over the include set — the fallback when no index
 * exists. Identifiers match on `\w` / `$` boundaries so `foo` does not hit
 * `foobar`; non-UTF8-unreadable files are skipped rather than failing a plan.
 */
function symbolFilesFromTextScan(
  root: string,
  includeFiles: readonly string[],
  names: readonly string[],
): Set<string> {
  const files = new Set<string>();
  if (names.length === 0) return files;
  const patterns = names.map(
    (name) => new RegExp(`(?<![\\w$])${escapeRegExp(name)}(?![\\w$])`, "u"),
  );
  for (const relPath of includeFiles) {
    const source = readTextFile(root, relPath);
    if (source === undefined) continue;
    if (patterns.some((pattern) => pattern.test(source))) files.add(relPath);
  }
  return files;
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
 * forward, and find importers by a basename prefilter on specifiers that the
 * resolver then confirms (same idea as the spec's reverse-candidate scan, so
 * path aliases and barrels are covered).
 */
function addResolverNeighbours(
  root: string,
  files: Set<string>,
  targets: readonly string[],
  includeFiles?: readonly string[],
): void {
  if (targets.length === 0) return;
  const resolver = getRuntimeModuleResolver();
  const scanned = includeFiles ?? collectFiles(runtimeIndexContext());
  const scannable = new Set(scanned);

  for (const target of targets) {
    const absolute = resolve(root, target);
    const source = readTextFile(root, target);
    if (source === undefined) continue;
    for (const specifier of importSpecifiers(source)) {
      const resolved = resolver.resolveModuleSpecifier(absolute, specifier);
      if (resolved !== null && scannable.has(resolved)) files.add(resolved);
    }
  }

  const targetSet = new Set(targets);
  const stems = [
    ...new Set(targets.map((target) => basename(target, extname(target)))),
  ];
  for (const candidate of scanned) {
    if (targetSet.has(candidate)) continue;
    const source = readTextFile(root, candidate);
    if (source === undefined) continue;
    const absolute = resolve(root, candidate);
    for (const specifier of importSpecifiers(source)) {
      if (!stems.some((stem) => specifier.includes(stem))) continue;
      const resolved = resolver.resolveModuleSpecifier(absolute, specifier);
      if (resolved !== null && targetSet.has(resolved)) {
        files.add(candidate);
        break;
      }
    }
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
