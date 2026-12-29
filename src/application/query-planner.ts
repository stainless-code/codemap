import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import { basename, dirname, extname, posix, resolve } from "node:path";

import { NEAREST_TSCONFIG } from "../constants";
import { findStylesheetImports } from "../css-parser";
import type { ImportKind } from "../db";
import { createDiskSpelling } from "../disk-spelling";
import { MOCKS, TEST_LOADERS } from "../extractors/test-loaders";
import { discoverWorkspaceRoots } from "../group-by";
import { importerKind, isStylesheet } from "../import-paths";
import {
  pathEscapesProjectRoot,
  pathTraversesSymlinkOutsideRoot,
  projectRelativePathFromResolved,
  projectRelativePathLexicalThenCanonical,
} from "../path-containment";
import { getRuntimeModuleResolver } from "../resolver";
import { getCodemapConfig, getTsconfigPath } from "../runtime";
import { hasScriptParts } from "../script-parts";
import type { CodemapDatabase } from "../sqlite-db";
import { openCodemapDatabase } from "../sqlite-db";
import { createTsconfigReader, mappedTargets } from "../tsconfig";
import { readIndexCoverage } from "./index-coverage";
import {
  collectFiles,
  isIndexableProjectPath,
  runtimeIndexContext,
} from "./index-engine";
import { inspectPlanIndex } from "./index-inspection";
import { readSnapshot } from "./read-snapshot";
import type { RecipeParamValues } from "./recipe-params";
import { FILE_ANCHOR_PARAMS, SYMBOL_ANCHOR_PARAMS } from "./recipes-loader";
import type {
  RecipeAnchor,
  RecipePlanHints,
  RecipePlanScope,
} from "./recipes-loader";

export type PlannerIndexStatus =
  | "used"
  | "no-index"
  | "incomplete-index"
  | "unreadable-index"
  | "stale-index"
  | "legacy-index"
  | "unprobed";

export type PlanNoteKind =
  | "outside-root"
  | "symlink-outside"
  | "symlink"
  | "missing"
  | "directory"
  | "prefix-empty";

export interface PlanNote {
  kind: PlanNoteKind;
  value: string;
}

export type PlanFullReason =
  | "global"
  | "no-anchor-value"
  | "anchors-rejected"
  | "unresolved-imports"
  | "transitive-needs-index"
  | "name-predicate-not-exact"
  | "name-not-searchable"
  | "name-too-common"
  | "calls-without-provenance";

export interface QueryPlan {
  anchor: RecipeAnchor;
  mode: "scoped" | "full";
  files: string[];
  /** Not emitted in `--json` — the shape there is exactly `{anchor, mode, files}`. */
  fullReason?: PlanFullReason | undefined;
  specifiers?: SpecifierIndex | undefined;
  notes: PlanNote[];
  index: PlannerIndexStatus;
}

export interface BuildQueryPlanOpts {
  anchor: RecipeAnchor;
  params?: RecipeParamValues | undefined;
  sql?: string | undefined;
  plan?: RecipePlanHints | undefined;
  mentionsOnly?: boolean | undefined;
  includedFiles?: readonly string[] | undefined;
  root?: string | undefined;
  databasePath?: string | undefined;
  autoIndex?: boolean | undefined;
}

export interface ScannedImport {
  specifier: string;
  kind: ImportKind;
}

export type SpecifierIndex = ReadonlyMap<string, readonly ScannedImport[]>;

export const FILE_LIST_SEPARATOR = "\u001e";

const NAME_KEYED_SOURCES: readonly {
  table: string;
  column: string;
  dotted?: boolean;
}[] = [
  { table: "references", column: "name" },
  { table: "calls", column: "callee_name", dotted: true },
  { table: "exports", column: "name" },
  { table: "import_specifiers", column: "imported_name" },
  { table: "jsx_elements", column: "component_name", dotted: true },
];

export function buildQueryPlan(opts: BuildQueryPlanOpts): QueryPlan {
  if (opts.anchor === "global") {
    return fullPlan("global", "global", [], "unprobed");
  }
  const config = getCodemapConfig();
  const root = resolve(opts.root ?? config.root);
  const databasePath = opts.databasePath ?? config.databasePath;
  const autoIndex = opts.autoIndex ?? config.autoIndex;
  if (opts.anchor === "file") {
    return buildFilePlan(root, databasePath, autoIndex, opts);
  }
  return buildSymbolPlan(
    root,
    databasePath,
    opts.params,
    opts.sql,
    opts.plan,
    autoIndex,
    opts,
  );
}

interface FileAnchorSelection {
  targets: string[];
  prefixes: string[];
  notes: PlanNote[];
  supplied: number;
  dropped: number;
  missing: { value: string; relPath: string }[];
}

function buildFilePlan(
  root: string,
  databasePath: string,
  autoIndex: boolean,
  { params, plan, includedFiles }: BuildQueryPlanOpts,
): QueryPlan {
  const anchors = selectFileAnchors(root, params, plan);
  let probe = probePlannerIndex(databasePath, filePlanTables(anchors));
  probe = discardPartialProbe(probe);
  probe = discardStaleProbe(probe, autoIndex);
  const db = probe.db;
  try {
    return readSnapshot(db, () => {
      const files = new Set(anchors.targets);
      if (db !== undefined && anchors.missing.length > 0) {
        keepPersistedSeeds(db, files, anchors);
      }
      if (anchors.prefixes.length > 0) {
        addPrefixMatches(
          files,
          anchors.prefixes,
          includedFilePaths(db),
          anchors.notes,
        );
      }
      if (anchors.supplied === 0) {
        return fullPlan("file", "no-anchor-value", anchors.notes, probe.status);
      }
      const gone = anchors.missing
        .map((entry) => entry.relPath)
        .filter((relPath) => !files.has(relPath));
      const rejected = files.size === 0 && anchors.dropped === anchors.supplied;
      if (rejected && gone.length === 0) {
        return fullPlan(
          "file",
          "anchors-rejected",
          anchors.notes,
          probe.status,
        );
      }
      const seeds = [...files];
      const goneSet = new Set(gone);
      const walkSeeds = [...new Set([...seeds, ...gone])];
      const goneMatcher =
        goneSet.size > 0 ? createGonePathMatcher(root, goneSet) : undefined;
      let diskSpecifiers: SpecifierIndex | undefined;
      const specifiers = (): SpecifierIndex =>
        (diskSpecifiers ??= scanImportSpecifiers(
          root,
          includedFiles ?? collectFiles(runtimeIndexContext()),
        ));
      const scope = plan?.scope ?? "neighbours";
      if (scope !== "neighbours") {
        if (db !== undefined) {
          if (scope === "importers") {
            const depth = planDepth(plan, params);
            const closure = reverseDependencyClosure(db, walkSeeds, depth);
            for (const file of closure.keys()) {
              if (goneSet.has(file)) continue;
              files.add(file);
            }
          }
        } else if (scope === "importers") {
          const depth = planDepth(plan, params);
          reverseResolverClosure(
            root,
            files,
            walkSeeds,
            depth,
            specifiers(),
            goneSet,
            goneMatcher,
          );
        } else {
          return fullPlan(
            "file",
            "transitive-needs-index",
            anchors.notes,
            probe.status,
          );
        }
      } else if (db !== undefined) {
        addIndexNeighbours(db, files, walkSeeds);
      } else {
        addResolverNeighbours(
          root,
          files,
          walkSeeds,
          specifiers(),
          goneSet,
          goneMatcher,
        );
      }
      if (goneMatcher !== undefined && db !== undefined) {
        // The index-backed branches never consulted the matcher: ask it about every specifier on disk so an unmappable one widens the plan instead of silently scoping the importer out.
        for (const [file, specs] of specifiers()) {
          for (const { specifier } of specs)
            goneMatcher.matchingAnchor(file, specifier);
        }
      }
      if (goneMatcher !== undefined && goneMatcher.unmappable.length > 0) {
        return fullPlan(
          "file",
          "unresolved-imports",
          anchors.notes,
          probe.status,
        );
      }
      if (rejected && files.size === 0) {
        return fullPlan(
          "file",
          "anchors-rejected",
          anchors.notes,
          probe.status,
        );
      }
      return {
        anchor: "file",
        mode: "scoped",
        files: (db === undefined
          ? [...files].filter((file) => specifiers().has(file))
          : [...files]
        ).sort(),
        notes: anchors.notes,
        index: probe.status,
        ...(scope === "importers" ? { specifiers: diskSpecifiers } : {}),
      };
    });
  } finally {
    db?.close();
  }
}

function filePlanTables(anchors: FileAnchorSelection): string[] {
  const tables = ["dependencies"];
  if (anchors.prefixes.length > 0 || anchors.missing.length > 0) {
    tables.push("files");
  }
  return tables;
}

function keepPersistedSeeds(
  db: CodemapDatabase,
  files: Set<string>,
  anchors: FileAnchorSelection,
): void {
  const persisted = persistedPaths(
    db,
    anchors.missing.map((entry) => entry.relPath),
  );
  for (const entry of anchors.missing) {
    if (!persisted.has(entry.relPath)) continue;
    files.add(entry.relPath);
    anchors.dropped--;
    anchors.notes = anchors.notes.filter(
      (note) => !(note.kind === "missing" && note.value === entry.value),
    );
  }
}

function persistedPaths(
  db: CodemapDatabase,
  paths: readonly string[],
): Set<string> {
  const found = new Set<string>();
  for (const chunk of chunked(paths, 500)) {
    const placeholders = chunk.map(() => "?").join(", ");
    for (const row of db
      .query<{ path: string }>(
        `SELECT path FROM files WHERE path IN (${placeholders})`,
      )
      .all(...chunk)) {
      found.add(row.path);
    }
    for (const row of db
      .query<{ path: string }>(
        `SELECT DISTINCT from_path AS path FROM dependencies WHERE from_path IN (${placeholders})
           UNION SELECT DISTINCT to_path AS path FROM dependencies WHERE to_path IN (${placeholders})`,
      )
      .all(...chunk, ...chunk)) {
      found.add(row.path);
    }
  }
  return found;
}

function selectFileAnchors(
  root: string,
  params: RecipeParamValues | undefined,
  plan: RecipePlanHints | undefined,
): FileAnchorSelection {
  const prefixParams = new Set(plan?.prefixParams ?? []);
  const anchorParams = new Set([...FILE_ANCHOR_PARAMS, ...prefixParams]);
  const selection: FileAnchorSelection = {
    targets: [],
    prefixes: [],
    notes: [],
    supplied: 0,
    dropped: 0,
    missing: [],
  };
  for (const [name, value] of Object.entries(params ?? {})) {
    if (!anchorParams.has(name)) continue;
    for (const part of String(value).split(
      new RegExp(`[${FILE_LIST_SEPARATOR}\\r\\n]`),
    )) {
      const path = part.trim();
      if (path.length === 0) continue;
      selection.supplied++;
      if (prefixParams.has(name)) {
        if (pathEscapesProjectRoot(root, path)) {
          selection.notes.push({ kind: "outside-root", value: path });
          selection.dropped++;
          continue;
        }
        if (!selection.prefixes.includes(path)) selection.prefixes.push(path);
        continue;
      }
      classifyExactPath(root, path, selection);
    }
  }
  return selection;
}

/** Lexical first; the canonicalized retry covers a symlinked prefix (`/tmp` on macOS). */
function classifyExactPath(
  root: string,
  path: string,
  selection: FileAnchorSelection,
): void {
  const absolute = resolve(root, path);
  const requested = projectRelativePathLexicalThenCanonical(root, absolute);
  const relPath =
    requested && (createDiskSpelling(root)?.(requested) ?? requested);
  if (relPath === null) {
    selection.notes.push({ kind: "outside-root", value: path });
    selection.dropped++;
    return;
  }
  if (pathTraversesSymlinkOutsideRoot(root, absolute)) {
    selection.notes.push({ kind: "symlink-outside", value: path });
    selection.dropped++;
    return;
  }
  if (!existsSync(absolute)) {
    selection.notes.push({ kind: "missing", value: path });
    selection.missing.push({ value: path, relPath });
    selection.dropped++;
    return;
  }
  if (relPath !== "" && !isIndexableProjectPath(root, relPath)) {
    selection.notes.push({ kind: "symlink", value: path });
    selection.dropped++;
    return;
  }
  if (relPath === "" || !statSync(absolute).isFile()) {
    selection.notes.push({
      kind: "directory",
      value: relPath === "" ? path : relPath,
    });
    selection.dropped++;
    return;
  }
  if (!selection.targets.includes(relPath)) selection.targets.push(relPath);
}

function addPrefixMatches(
  files: Set<string>,
  prefixes: readonly string[],
  includedFiles: readonly string[],
  notes: PlanNote[],
): void {
  for (const prefix of prefixes) {
    const matches = prefixMatcher(prefix);
    let matched = false;
    for (const file of includedFiles) {
      if (!matches(file)) continue;
      matched = true;
      files.add(file);
    }
    if (!matched) notes.push({ kind: "prefix-empty", value: prefix });
  }
}

/**
 * Matcher for SQLite `path LIKE <prefix> || '%'`: ASCII letters fold case,
 * `%` and `_` in the value are wildcards, every other character literal.
 */
function prefixMatcher(prefix: string): (path: string) => boolean {
  let source = "";
  for (const char of prefix) {
    if (char === "%") source += "[\\s\\S]*";
    else if (char === "_") source += "[\\s\\S]";
    else source += escapeRegExp(asciiLower(char));
  }
  const pattern = new RegExp(`^${source}[\\s\\S]*$`, "u");
  return (path) => pattern.test(asciiLower(path));
}

function asciiLower(value: string): string {
  return value.replace(/[A-Z]/g, (char) => char.toLowerCase());
}

function includedFilePaths(db: CodemapDatabase | undefined): string[] {
  if (db === undefined) return collectFiles(runtimeIndexContext());
  return db
    .query<{ path: string }>("SELECT path FROM files")
    .all()
    .map((row) => row.path);
}

function buildSymbolPlan(
  root: string,
  databasePath: string,
  params: RecipeParamValues | undefined,
  sql: string | undefined,
  plan: RecipePlanHints | undefined,
  autoIndex: boolean,
  { mentionsOnly, includedFiles }: BuildQueryPlanOpts,
): QueryPlan {
  const names = symbolAnchorValues(params);
  if (names.length === 0) {
    return fullPlan("symbol", "no-anchor-value", [], "unprobed");
  }
  const scope = plan?.scope ?? "neighbours";
  if (sql !== undefined && !namePredicatesAreExact(sql)) {
    return fullPlan("symbol", "name-predicate-not-exact", [], "unprobed");
  }
  let probe = probePlannerIndex(
    databasePath,
    symbolPlanTables(sql, scope),
    scope === "calls" ? { calls: ["provenance"] } : undefined,
  );
  if (probe.status === "legacy-index") {
    return fullPlan("symbol", "calls-without-provenance", [], "legacy-index");
  }
  probe = discardPartialProbe(probe);
  probe = discardStaleProbe(probe, autoIndex);
  const db = probe.db;
  try {
    return readSnapshot(db, () => {
      if (db === undefined) {
        if (scope !== "neighbours") {
          return fullPlan("symbol", "transitive-needs-index", [], probe.status);
        }
        if (mentionsOnly === true) {
          if (!names.every(isSpelledOutInSource)) {
            return fullPlan("symbol", "name-not-searchable", [], probe.status);
          }
          const included = includedFiles ?? collectFiles(runtimeIndexContext());
          const files = filesMentioning(root, included, names);
          if (isTooCommon(files.length, included.length)) {
            return fullPlan("symbol", "name-too-common", [], probe.status);
          }
          return {
            anchor: "symbol",
            mode: "scoped",
            files,
            notes: [],
            index: probe.status,
          };
        }
        const scan = scanIncludeSet(
          root,
          collectFiles(runtimeIndexContext()),
          names,
        );
        const files = new Set(scan.matched);
        // Hop from every mentioning file: without the index a use is
        // indistinguishable from a declaration, so this is a superset.
        addResolverNeighbours(root, files, [...files], scan.specifierIndex);
        return {
          anchor: "symbol",
          mode: "scoped",
          files: [...files].sort(),
          notes: [],
          index: probe.status,
        };
      }
      const declarations = symbolFilesFromIndex(db, names);
      const files = new Set(declarations);
      for (const file of nameKeyedFilesFromIndex(db, names, sql)) {
        files.add(file);
      }
      const depth = planDepth(plan, params);
      if (scope === "calls") {
        for (const file of callClosureFiles(db, names, depth)) files.add(file);
        // The scope also covers one-hop file dependencies of the declaring files; the call walk does not reach those.
        addIndexNeighbours(db, files, [...declarations]);
      } else if (scope === "ancestors" || scope === "descendants") {
        for (const file of typeHeritageClosureFiles(db, names, depth, scope)) {
          files.add(file);
        }
      } else {
        // One hop out from where the identifier is declared; the name-keyed
        // tables already list every file that mentions it.
        addIndexNeighbours(db, files, [...declarations]);
      }
      if (sql !== undefined && readsTable(sql, "calls")) {
        addMemberCallSources(db, files, names);
      }
      return {
        anchor: "symbol",
        mode: "scoped",
        files: [...files].sort(),
        notes: [],
        index: probe.status,
      };
    });
  } finally {
    db?.close();
  }
}

function fullPlan(
  anchor: RecipeAnchor,
  fullReason: PlanFullReason,
  notes: PlanNote[],
  index: PlannerIndexStatus,
): QueryPlan {
  return { anchor, mode: "full", files: [], fullReason, notes, index };
}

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

const IDENTIFIER = /^#?[\p{ID_Start}$_][\p{ID_Continue}$]*$/u;

function isSpelledOutInSource(name: string): boolean {
  return IDENTIFIER.test(name) && name !== "default";
}

function planDepth(
  plan: RecipePlanHints | undefined,
  params: RecipeParamValues | undefined,
): number {
  const name = plan?.depthParam;
  if (name === undefined) return 1;
  const raw = params?.[name];
  const parsed = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return 1;
  return Math.floor(parsed);
}

interface OpenedIndex {
  status: PlannerIndexStatus;
  db?: CodemapDatabase;
}

function symbolPlanTables(
  sql: string | undefined,
  scope: RecipePlanScope,
): string[] {
  const tables = new Set(["symbols"]);
  if (sql !== undefined) {
    for (const source of NAME_KEYED_SOURCES) {
      if (readsTable(sql, source.table)) tables.add(source.table);
    }
  }
  if (scope === "ancestors" || scope === "descendants") {
    tables.add("type_heritage");
  } else {
    if (scope === "calls") tables.add("calls");
    tables.add("dependencies");
  }
  if (tables.has("calls")) tables.add("call_sources");
  return [...tables];
}

function probePlannerIndex(
  databasePath: string,
  tables: readonly string[],
  requiredColumns: Readonly<Record<string, readonly string[]>> = {},
): OpenedIndex {
  if (!existsSync(databasePath)) return { status: "no-index" };
  let db: CodemapDatabase | undefined;
  try {
    if (!statSync(databasePath).isFile()) return { status: "unreadable-index" };
    db = openCodemapDatabase(databasePath, true);
    const present = new Set(
      db
        .query<{ name: string }>(
          `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${tables
            .map(() => "?")
            .join(", ")})`,
        )
        .all(...tables)
        .map((row) => row.name),
    );
    if (tables.some((table) => !present.has(table))) {
      closeQuietly(db);
      return { status: "incomplete-index" };
    }
    for (const [table, columns] of Object.entries(requiredColumns)) {
      const presentColumns = new Set(
        db
          .query<{ name: string }>(`PRAGMA table_info("${table}")`)
          .all()
          .map((row) => row.name),
      );
      if (columns.some((column) => !presentColumns.has(column))) {
        closeQuietly(db);
        return { status: "legacy-index" };
      }
    }
    const open = db;
    // Hand the handle to the caller before leaving the guarded block, so a later throw cannot close a connection still in use.
    db = undefined;
    return { status: "used", db: open };
  } catch {
    closeQuietly(db);
    return { status: "unreadable-index" };
  }
}

function discardPartialProbe(probe: OpenedIndex): OpenedIndex {
  if (probe.db === undefined) return probe;
  const db = probe.db;
  let partial: boolean;
  try {
    partial = readIndexCoverage(db).coverage === "partial";
  } catch {
    partial = false;
  }
  if (!partial) return probe;
  closeQuietly(db);
  return { status: "stale-index" };
}

function discardStaleProbe(
  probe: OpenedIndex,
  autoIndex: boolean,
): OpenedIndex {
  if (
    autoIndex &&
    probe.db !== undefined &&
    inspectPlanIndex(probe.db) === "stale"
  ) {
    closeQuietly(probe.db);
    return { status: "stale-index" };
  }
  return probe;
}

function tsconfigSettingOrNearest(): string | null {
  try {
    return getTsconfigPath();
  } catch {
    return NEAREST_TSCONFIG;
  }
}

function closeQuietly(db: CodemapDatabase | undefined): void {
  try {
    db?.close();
  } catch {}
}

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
            `SELECT DISTINCT file_path FROM "${source.table}" WHERE ${source.column} LIKE ? ESCAPE '\\'`,
          )
          .all(`%.${escapeLike(name)}`);
        for (const row of dotted) files.add(row.file_path);
      }
    }
  }
  return files;
}

function readsTable(sql: string, table: string): boolean {
  const name = escapeRegExp(table);
  const tick = String.fromCharCode(0x60);
  // Project recipes quote `references` (a SQL keyword) and may quote any table
  // with double quotes, backticks, or brackets. The lookahead replaces `\b` so
  // a closing quote followed by whitespace still matches.
  const pattern = `\\b(?:from|join)\\s+(?:\\w+\\.)?(?:\\[${name}\\]|"${name}"|${tick}${name}${tick}|${name})(?![\\w$])`;
  return new RegExp(pattern, "i").test(sql);
}

function namePredicatesAreExact(sql: string): boolean {
  const sources = [{ table: "symbols", column: "name" }, ...NAME_KEYED_SOURCES];
  for (const source of sources) {
    if (!readsTable(sql, source.table)) continue;
    const predicates =
      "dotted" in source ? withoutDottedSuffix(sql, source.column) : sql;
    if (!namePredicateIsExact(predicates, source.column)) return false;
  }
  return true;
}

function withoutDottedSuffix(sql: string, column: string): string {
  const name = String.raw`(?:\w+\.)?\w+`;
  return sql.replace(
    new RegExp(
      String.raw`substr\(\s*(?:\w+\.)?${column}\s*,\s*-length\((${name})\)\s*-\s*1\s*\)\s*=\s*'\.'\s*\|\|\s*\1(?![\w.])`,
      "gi",
    ),
    "0",
  );
}

function columnReferencePattern(column: string): RegExp {
  const name = escapeRegExp(column);
  const tick = String.fromCharCode(0x60);
  const qualifier = String.raw`(?:[A-Za-z_][\w$]*\s*\.\s*)*`;
  const quoted = String.raw`(?:${name}|"${name}"|\[${name}\]|${tick}${name}${tick})`;
  return new RegExp(String.raw`(?<![\w$])${qualifier}${quoted}(?![\w$])`, "gi");
}

const NAME_COMPARISON =
  /^(?:<>|!=|<=|>=|=|<|>|(?:NOT\s+)?(?:LIKE|GLOB|MATCH|REGEXP|BETWEEN|IN|IS)(?![\w$]))/i;
const NAME_CLAUSE_END =
  /^(?:FROM|WHERE|SELECT|AND|OR|ON|JOIN|USING|GROUP|ORDER|HAVING|LIMIT|AS|UNION|THEN|WHEN|ELSE|END|SET|ASC|DESC)(?![\w$])/i;

function namePredicateIsExact(sql: string, column: string): boolean {
  // String literals can spell a column name; they are values, not references.
  const stripped = sql.replace(/'(?:[^']|'')*'/g, "''");
  for (const match of stripped.matchAll(columnReferencePattern(column))) {
    const after = match.index + match[0].length;
    if (!nameOccurrenceIsExact(stripped, match.index, after)) return false;
  }
  return true;
}

function nameOccurrenceIsExact(
  sql: string,
  at: number,
  after: number,
): boolean {
  const { insideParens, earlierArgument } = enclosingParens(sql, at);
  let depth = 0;
  let expression = false;
  for (let i = after; i < sql.length; i += 1) {
    const rest = sql.slice(i);
    if (/^\s/u.test(rest)) continue;
    const char = sql[i];
    if (char === "(") {
      depth += 1;
      expression = true;
      continue;
    }
    if (char === ")") {
      if (depth > 0) depth -= 1;
      expression = true;
      continue;
    }
    if (char === ";") return true;
    if (char === ",") {
      if (depth === 0 && !insideParens) return true;
      expression = true;
      continue;
    }
    const clauseEnd = NAME_CLAUSE_END.exec(rest);
    if (clauseEnd !== null) {
      if (depth === 0) return true;
      expression = true;
      i += clauseEnd[0].length - 1;
      continue;
    }
    const comparison = NAME_COMPARISON.exec(rest);
    if (comparison !== null) {
      const operand = rest.slice(comparison[0].length);
      const operator = comparison[0].toUpperCase().replace(/\s+/g, " ");
      if (!expression) {
        if (operator === "=") return isValueOperand(operand);
        return operator === "IN" && isPlaceholderList(operand);
      }
      // A guard that filters on something else — `instr(path, … || name || …) = 0`
      // — leaves it complete, but only while the column is not itself the value
      // the guard inspects, as it would be in `instr(name, 'x') = 0`.
      return (
        operator === "=" && !COMPARES_TO_VALUE.test(operand) && earlierArgument
      );
    }
    expression = true;
  }
  return true;
}

const COMPARES_TO_VALUE = /^\s*(?:\?|'')/;

/** `true` when a comparison's right operand is a value rather than an expression, a subquery, or a group. */
function isValueOperand(rest: string): boolean {
  return !/^\s*\(|^\s*[A-Za-z_][\w$]*\s*\(/u.test(rest);
}

function enclosingParens(
  sql: string,
  at: number,
): { insideParens: boolean; earlierArgument: boolean } {
  let depth = 0;
  let earlierArgument = false;
  for (let i = at - 1; i >= 0; i -= 1) {
    const char = sql[i];
    if (char === ")") depth += 1;
    else if (char === "(") {
      if (depth === 0) return { insideParens: true, earlierArgument };
      depth -= 1;
    } else if (char === "," && depth === 0) earlierArgument = true;
  }
  return { insideParens: false, earlierArgument: false };
}

function isPlaceholderList(rest: string): boolean {
  return /^\s*\(\s*\?(?:\s*,\s*\?)*\s*\)/u.test(rest);
}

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

export function reverseDependencyClosure(
  db: CodemapDatabase,
  seeds: readonly string[],
  depth: number,
  extraImporters?: ReadonlyMap<string, readonly string[]>,
): Map<string, number> {
  const seen = new Map(seeds.map((seed) => [seed, 0]));
  let frontier = [...seen.keys()];
  for (let hop = 0; hop < depth && frontier.length > 0; hop++) {
    const next: string[] = [];
    for (const chunk of chunked(frontier, 500)) {
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = db
        .query<{ from_path: string }>(
          `SELECT DISTINCT from_path FROM dependencies WHERE to_path IN (${placeholders})`,
        )
        .all(...chunk);
      for (const row of rows) {
        if (seen.has(row.from_path)) continue;
        seen.set(row.from_path, hop + 1);
        next.push(row.from_path);
      }
      if (extraImporters !== undefined) {
        for (const node of chunk) {
          for (const fromPath of extraImporters.get(node) ?? []) {
            if (seen.has(fromPath)) continue;
            seen.set(fromPath, hop + 1);
            next.push(fromPath);
          }
        }
      }
    }
    frontier = next;
  }
  return seen;
}

/** Files that decide where calls of members called `names` lead: the types and base classes on the way. */
function addMemberCallSources(
  db: CodemapDatabase,
  files: Set<string>,
  names: Iterable<string>,
): void {
  for (const { path } of db
    .query<{ path: string }>(
      `WITH callers(file_path) AS (
         SELECT DISTINCT c.file_path
         FROM json_each(?) wanted
         CROSS JOIN symbols m ON m.name = wanted.value AND m.class_scope_id IS NOT NULL
         CROSS JOIN calls c ON c.callee_symbol_id = m.id
       )
       SELECT source_path AS path FROM callers JOIN call_sources USING (file_path)
       UNION
       SELECT resolved_path FROM callers JOIN imports USING (file_path)
       WHERE resolved_path IS NOT NULL`,
    )
    .all(JSON.stringify([...names]))) {
    files.add(path);
  }
}

function collectSymbolFiles(
  db: CodemapDatabase,
  names: readonly string[],
  seen: Set<string>,
  files: Set<string>,
): string[] {
  const fresh: string[] = [];
  for (const name of names) {
    if (seen.has(name)) continue;
    seen.add(name);
    fresh.push(name);
  }
  if (fresh.length === 0) return fresh;
  for (const chunk of chunked(fresh, 500)) {
    const placeholders = chunk.map(() => "?").join(", ");
    const rows = db
      .query<{ file_path: string }>(
        `SELECT DISTINCT file_path FROM symbols WHERE name IN (${placeholders})`,
      )
      .all(...chunk);
    for (const row of rows) files.add(row.file_path);
  }
  return fresh;
}

function callClosureFiles(
  db: CodemapDatabase,
  names: readonly string[],
  depth: number,
): Set<string> {
  const files = new Set<string>();
  const seen = new Set<string>();
  let frontier = collectSymbolFiles(db, names, seen, files);
  for (let hop = 0; hop < depth && frontier.length > 0; hop++) {
    const discovered: string[] = [];
    for (const chunk of chunked(frontier, 500)) {
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = db
        .query<{ name: string; file_path: string }>(
          `SELECT DISTINCT callee_name AS name, file_path FROM calls
             WHERE caller_name IN (${placeholders})
           UNION
           SELECT DISTINCT caller_name AS name, file_path FROM calls
             WHERE callee_name IN (${placeholders})
           UNION
           SELECT DISTINCT m.name, c.file_path FROM calls c
             JOIN symbols m ON m.id = c.callee_symbol_id
             WHERE c.caller_name IN (${placeholders})
               AND m.class_scope_id IS NOT NULL
           UNION
           SELECT DISTINCT c.caller_name, c.file_path FROM symbols m
             JOIN calls c ON c.callee_symbol_id = m.id
             WHERE m.name IN (${placeholders})
               AND m.class_scope_id IS NOT NULL`,
        )
        .all(...chunk, ...chunk, ...chunk, ...chunk);
      for (const row of rows) {
        discovered.push(row.name);
        files.add(row.file_path);
      }
    }
    frontier = collectSymbolFiles(db, discovered, seen, files);
  }
  addMemberCallSources(db, files, seen);
  return files;
}

/** The planner matches on the name alone, which can only widen the file set, never narrow it. */
function typeHeritageClosureFiles(
  db: CodemapDatabase,
  names: readonly string[],
  depth: number,
  direction: "ancestors" | "descendants",
): Set<string> {
  const files = new Set<string>();
  const seen = new Set<string>();
  let frontier = collectSymbolFiles(db, names, seen, files);
  for (let hop = 0; hop < depth && frontier.length > 0; hop++) {
    const discovered: string[] = [];
    for (const chunk of chunked(frontier, 500)) {
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = db
        .query<{ name: string }>(
          direction === "ancestors"
            ? `SELECT DISTINCT base_simple_name AS name FROM type_heritage
                 WHERE child_name IN (${placeholders})
                   AND resolution_kind IN ('same-file', 'imported')`
            : `SELECT DISTINCT child_name AS name FROM type_heritage
                 WHERE base_simple_name IN (${placeholders})
                   AND resolution_kind IN ('same-file', 'imported')`,
        )
        .all(...chunk);
      for (const row of rows) discovered.push(row.name);
    }
    frontier = collectSymbolFiles(db, discovered, seen, files);
  }
  return files;
}

function isTooCommon(mentions: number, included: number): boolean {
  return mentions > 200 && mentions > included / 4;
}

const CHARACTER_ESCAPE =
  /\\(?:u\{([0-9a-f]{1,6})\}|u([0-9a-f]{4})|x([0-9a-f]{2}))/gi;

function filesMentioning(
  root: string,
  includedFiles: readonly string[],
  names: readonly string[],
): string[] {
  const patterns = names.map(wholeWordPattern);
  const mentions = (text: string) =>
    patterns.some((pattern) => pattern.test(text));
  return includedFiles.filter((relPath) => {
    let bytes: Buffer;
    try {
      bytes = readFileSync(resolve(root, relPath));
    } catch {
      // Whether it matters is unknown, so the index run has to look at it.
      return true;
    }
    const escaped = bytes.includes("\\u") || bytes.includes("\\x");
    if (!escaped && !names.some((name) => bytes.includes(name))) return false;
    const source = bytes.toString("utf8");
    return mentions(source) || (escaped && mentions(unescape(source)));
  });
}

function unescape(source: string): string {
  return source.replace(
    CHARACTER_ESCAPE,
    (match, braced?: string, unicode?: string, hex?: string) => {
      const code = Number.parseInt(braced ?? unicode ?? hex ?? "", 16);
      return code <= 0x10ffff ? String.fromCodePoint(code) : match;
    },
  );
}

function wholeWordPattern(name: string): RegExp {
  return new RegExp(`(?<![\\w$])${escapeRegExp(name)}(?![\\w$])`, "u");
}

interface IncludeScan {
  matched: Set<string>;
  specifierIndex: Map<string, ScannedImport[]>;
}

/** One pass over the include set: whole-word identifier match and import specifiers per file. */
function scanIncludeSet(
  root: string,
  includeFiles: readonly string[],
  names: readonly string[],
): IncludeScan {
  const patterns = names.map(wholeWordPattern);
  const matched = new Set<string>();
  const specifierIndex = new Map<string, ScannedImport[]>();
  for (const relPath of includeFiles) {
    const source = readTextFile(root, relPath);
    if (source === undefined) continue;
    specifierIndex.set(relPath, importSpecifiers(relPath, source));
    if (patterns.some((pattern) => pattern.test(source))) matched.add(relPath);
  }
  return { matched, specifierIndex };
}

function scanImportSpecifiers(
  root: string,
  includeFiles: readonly string[],
): SpecifierIndex {
  return scanIncludeSet(root, includeFiles, []).specifierIndex;
}

/**
 * Whitespace and JS comments allowed between a specifier keyword, its call parenthesis, and its string literal. Each iteration consumes one whitespace character, one whole block comment, or a line comment through the end of its line, so there is exactly one way to match a run of whitespace, comments or slashes.
 */
const SPECIFIER_TRIVIA = String.raw`(?:\s|/\*(?:[^*]|\*(?!/))*\*/|//[^\r\n]*(?![^\r\n]))*`;

const LOADERS = [...TEST_LOADERS, ...MOCKS].join("|");

const SPECIFIER_PATTERN = new RegExp(
  String.raw`\b(from|import|require|${LOADERS})\b` +
    SPECIFIER_TRIVIA +
    String.raw`(?:url)?\(?` +
    SPECIFIER_TRIVIA +
    String.raw`["']([^"'\r\n]+)["']`,
  "g",
);

const LOADER_WITH_TYPES_PATTERN = new RegExp(
  String.raw`\b(${LOADERS})\b` +
    SPECIFIER_TRIVIA +
    String.raw`<[^]{0,1000}?>` +
    SPECIFIER_TRIVIA +
    String.raw`\(` +
    SPECIFIER_TRIVIA +
    String.raw`["']([^"'\r\n]+)["']`,
  "g",
);

const SCRIPT_SRC_PATTERN =
  /<(script)\s(?:[^>]*\s)?src\s*=\s*["']?([^"'\s>]+)/gi;

function importSpecifiers(relPath: string, source: string): ScannedImport[] {
  if (isStylesheet(relPath)) {
    return findStylesheetImports(source).map((specifier) => ({
      specifier,
      kind: "import",
    }));
  }
  return [SPECIFIER_PATTERN, LOADER_WITH_TYPES_PATTERN, SCRIPT_SRC_PATTERN]
    .flatMap((pattern) => [...source.matchAll(pattern)])
    .map(([, keyword, specifier = ""]) => ({
      specifier: unescape(specifier),
      kind: keyword === "require" ? "require" : "import",
    }));
}

function addResolverNeighbours(
  root: string,
  files: Set<string>,
  targets: readonly string[],
  specifierIndex: SpecifierIndex,
  gone: ReadonlySet<string> = NO_PATHS,
  matcher?: GonePathMatcher,
): void {
  if (targets.length === 0) return;
  const resolver = getRuntimeModuleResolver();
  const resolved = new ResolutionCache();

  for (const target of targets) {
    const absolute = resolve(root, target);
    for (const { specifier, kind } of specifiersOf(
      root,
      target,
      specifierIndex,
    )) {
      const path = resolved.resolve(resolver, absolute, specifier, kind);
      if (path !== null && specifierIndex.has(path)) files.add(path);
    }
  }

  addResolverImporters(
    root,
    files,
    targets,
    specifierIndex,
    resolver,
    resolved,
    gone,
    matcher,
  );
}

function addResolverImporters(
  root: string,
  files: Set<string>,
  targets: readonly string[],
  specifierIndex: SpecifierIndex,
  resolver: ReturnType<typeof getRuntimeModuleResolver>,
  resolved: ResolutionCache,
  gone: ReadonlySet<string> = NO_PATHS,
  matcher?: GonePathMatcher,
): void {
  if (targets.length === 0) return;
  const targetSet = new Set(targets);
  const hints = candidateHints(targets);
  const goneMatcher =
    gone.size > 0 ? (matcher ?? createGonePathMatcher(root, gone)) : undefined;
  for (const [candidate, specifiers] of specifierIndex) {
    if (targetSet.has(candidate)) continue;
    const absolute = resolve(root, candidate);
    for (const { specifier, kind } of specifiers) {
      if (!isImportCandidate(specifier, hints)) continue;
      const path = resolved.resolve(resolver, absolute, specifier, kind);
      if (path !== null && targetSet.has(path)) {
        files.add(candidate);
        break;
      }
      if (
        goneMatcher !== undefined &&
        goneMatcher.matchingAnchor(candidate, specifier) !== null
      ) {
        files.add(candidate);
        break;
      }
    }
  }
}

const NO_PATHS: ReadonlySet<string> = new Set<string>();

const SOURCE_EXTENSIONS: readonly string[] = [
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".json",
];

function withoutSourceExtension(path: string): string {
  const lower = path.toLowerCase();
  for (const compound of [".d.ts", ".d.mts", ".d.cts"]) {
    if (lower.endsWith(compound)) return path.slice(0, -compound.length);
  }
  const ext = extname(path).toLowerCase();
  return SOURCE_EXTENSIONS.includes(ext) ? path.slice(0, -ext.length) : path;
}

export type SpecifierKind = "import" | "require" | "both";

export interface GonePathMatcher {
  matchingAnchor(
    importer: string,
    specifier: string,
    kind?: SpecifierKind,
  ): string | null;
  readonly unmappable: string[];
}

const BUILTIN_SPECIFIERS: ReadonlySet<string> = new Set(builtinModules);

function isBuiltinSpecifier(specifier: string): boolean {
  return (
    BUILTIN_SPECIFIERS.has(specifier) ||
    BUILTIN_SPECIFIERS.has(specifier.replace(/^node:/u, ""))
  );
}

function candidateExistsOnDisk(root: string, candidate: string): boolean {
  if (
    projectRelativePathFromResolved(root, resolve(root, candidate)) === null
  ) {
    return false;
  }
  const forms = [candidate];
  for (const ext of SOURCE_EXTENSIONS) {
    forms.push(`${candidate}${ext}`, `${candidate}/index${ext}`);
  }
  return forms.some((form) => existsSync(resolve(root, form)));
}

function parseJsonc(text: string): unknown {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++;
      out += " ";
      continue;
    }
    out += ch;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/gu, "$1")) as unknown;
}

function readJsonObject(absPath: string): Record<string, unknown> | undefined {
  let text: string;
  try {
    text = readFileSync(absPath, "utf8");
  } catch {
    return undefined;
  }
  try {
    const parsed = parseJsonc(text) as unknown;
    return typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export function createGonePathMatcher(
  root: string,
  gone: ReadonlySet<string>,
): GonePathMatcher {
  const resolvedRoot = resolve(root);
  const relOf = (absPath: string): string =>
    projectRelativePathFromResolved(resolvedRoot, absPath) ?? "";
  const goneStems = [...gone].map((target) => ({
    target,
    stem: withoutSourceExtension(target.replace(/\/+$/u, "")),
  }));
  const unmappableList: string[] = [];
  const unmappableSeen = new Set<string>();
  const packageCache = new Map<
    string,
    { dirRel: string; imports: Record<string, unknown> | undefined } | undefined
  >();

  const setting: string | null = tsconfigSettingOrNearest();
  const tsconfigs = createTsconfigReader(setting);

  function nearestPackage(
    importerDirAbs: string,
  ):
    | { dirRel: string; imports: Record<string, unknown> | undefined }
    | undefined {
    if (packageCache.has(importerDirAbs)) {
      return packageCache.get(importerDirAbs);
    }
    let result:
      | { dirRel: string; imports: Record<string, unknown> | undefined }
      | undefined;
    let dir = importerDirAbs;
    for (;;) {
      const file = resolve(dir, "package.json");
      if (existsSync(file)) {
        const parsed = readJsonObject(file);
        result = {
          dirRel: relOf(dir),
          imports:
            parsed !== undefined &&
            typeof parsed.imports === "object" &&
            parsed.imports !== null &&
            !Array.isArray(parsed.imports)
              ? (parsed.imports as Record<string, unknown>)
              : undefined,
        };
        break;
      }
      if (dir === resolvedRoot) break;
      const parent = dirname(dir);
      if (
        parent === dir ||
        projectRelativePathFromResolved(resolvedRoot, parent) === null
      ) {
        break;
      }
      dir = parent;
    }
    packageCache.set(importerDirAbs, result);
    return result;
  }

  let packagesIndexCache:
    | { packages: WorkspacePackage[]; depNames: ReadonlySet<string> }
    | undefined;

  let installedCache: ReadonlySet<string> | undefined;

  function installedPackageNames(): ReadonlySet<string> {
    if (installedCache !== undefined) return installedCache;
    const names = new Set<string>();
    const rootAbs = resolve(resolvedRoot, "node_modules");
    let entries: Array<{
      name: string;
      isDirectory(): boolean;
      isSymbolicLink(): boolean;
    }>;
    try {
      entries = readdirSync(rootAbs, { withFileTypes: true });
    } catch {
      installedCache = names;
      return names;
    }
    for (const entry of entries) {
      if (entry.name.startsWith("@")) {
        let scoped: Array<{
          name: string;
          isDirectory(): boolean;
          isSymbolicLink(): boolean;
        }>;
        try {
          scoped = readdirSync(resolve(rootAbs, entry.name), {
            withFileTypes: true,
          });
        } catch {
          continue;
        }
        for (const sub of scoped) {
          if (sub.isDirectory() || sub.isSymbolicLink())
            names.add(`${entry.name}/${sub.name}`);
        }
      } else if (entry.isDirectory() || entry.isSymbolicLink()) {
        names.add(entry.name);
      }
    }
    installedCache = names;
    return names;
  }

  function isExplainedNoise(specifier: string): boolean {
    const base = packageBaseName(specifier);
    return (
      isBuiltinSpecifier(specifier) ||
      specifier.startsWith("bun:") ||
      projectPackagesIndex().depNames.has(base) ||
      installedPackageNames().has(base)
    );
  }

  function projectPackagesIndex(): {
    packages: WorkspacePackage[];
    depNames: ReadonlySet<string>;
  } {
    if (packagesIndexCache !== undefined) return packagesIndexCache;
    const packages: WorkspacePackage[] = [];
    const depNames = new Set<string>();
    const seenDirs = new Set<string>();
    const readPackage = (dirRel: string): void => {
      if (seenDirs.has(dirRel)) return;
      seenDirs.add(dirRel);
      const parsed = readJsonObject(
        resolve(resolvedRoot, dirRel, "package.json"),
      );
      if (parsed === undefined) return;
      for (const field of [
        "dependencies",
        "devDependencies",
        "peerDependencies",
        "optionalDependencies",
      ]) {
        const deps = parsed[field];
        if (typeof deps === "object" && deps !== null && !Array.isArray(deps)) {
          for (const name of Object.keys(deps)) depNames.add(name);
        }
      }
      if (Array.isArray(parsed.bundledDependencies)) {
        for (const name of parsed.bundledDependencies) {
          if (typeof name === "string") depNames.add(name);
        }
      }
      if (typeof parsed.name !== "string") return;
      packages.push({
        name: parsed.name,
        dirRel,
        main: typeof parsed.main === "string" ? parsed.main : undefined,
        exports: parsed.exports,
      });
    };
    const stack: Array<{ abs: string; rel: string }> = [
      { abs: resolvedRoot, rel: "" },
    ];
    while (stack.length > 0) {
      const { abs, rel } = stack.pop() as { abs: string; rel: string };
      let entries: Array<{
        name: string;
        isDirectory(): boolean;
        isSymbolicLink(): boolean;
      }>;
      try {
        entries = readdirSync(abs, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        const childRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
        if (entry.name === "package.json" && !entry.isDirectory()) {
          readPackage(rel);
        } else if (
          entry.isDirectory() &&
          entry.name !== "node_modules" &&
          entry.name !== ".git"
        ) {
          stack.push({ abs: resolve(abs, entry.name), rel: childRel });
        }
      }
    }
    for (const dirRel of discoverWorkspaceRoots(resolvedRoot)) {
      readPackage(dirRel);
    }
    packages.sort((a, b) => b.name.length - a.name.length);
    packagesIndexCache = { packages, depNames };
    return packagesIndexCache;
  }

  function expandSpecifier(
    importer: string,
    specifier: string,
    kind: SpecifierKind,
  ): { candidates: string[]; explained: boolean } {
    const importerDirAbs = resolve(
      resolvedRoot,
      dirname(importer) === "." ? "" : dirname(importer),
    );
    if (
      specifier === "." ||
      specifier === ".." ||
      specifier.startsWith("./") ||
      specifier.startsWith("../")
    ) {
      const joined = posix.normalize(
        posix.join(posix.dirname(importer), specifier),
      );
      if (joined === ".." || joined.startsWith("../")) {
        return { candidates: [], explained: true };
      }
      return { candidates: [joined], explained: true };
    }
    const conditions = new Set([
      "node",
      ...(kind === "both" ? ["import", "require"] : [kind]),
      ...tsconfigs.conditionsFor(resolve(resolvedRoot, importer)),
    ]);
    const relativeTo = (paths: string[]): string[] =>
      paths.map(relOf).filter((path) => path !== "");
    const mapped = tsconfigs
      .mappingsFor(resolve(resolvedRoot, importer), true)
      .map((mapping) => mappedTargets(mapping, specifier));
    const aliased = relativeTo(
      mapped.find(({ paths }) => paths.length > 0)?.paths ?? [],
    );
    if (specifier.startsWith("#")) {
      const pkg = nearestPackage(importerDirAbs);
      if (pkg?.imports !== undefined) {
        const targets = matchPatternMap(pkg.imports, specifier, conditions);
        if (targets.length > 0) {
          return {
            candidates: targets.map((target) =>
              posix.join(pkg.dirRel, target.replace(/^\.\//u, "")),
            ),
            explained: true,
          };
        }
      }
      if (aliased.length > 0) return { candidates: aliased, explained: true };
      return { candidates: [], explained: false };
    }
    if (aliased.length > 0) return { candidates: aliased, explained: true };
    const { packages } = projectPackagesIndex();
    for (const pkg of packages) {
      if (specifier !== pkg.name && !specifier.startsWith(`${pkg.name}/`)) {
        continue;
      }
      const rest = specifier.slice(pkg.name.length).replace(/^\//u, "");
      const candidates = [
        rest === "" ? pkg.dirRel : posix.join(pkg.dirRel, rest),
      ];
      const exported = workspaceExportTarget(pkg, rest, conditions);
      for (const target of exported) {
        candidates.push(posix.join(pkg.dirRel, target.replace(/^\.\//u, "")));
      }
      if (exported.length === 0 && rest === "" && pkg.main !== undefined) {
        candidates.push(posix.join(pkg.dirRel, pkg.main.replace(/^\.\//u, "")));
      }
      return { candidates, explained: true };
    }
    return {
      candidates: relativeTo(mapped.flatMap(({ baseUrl }) => baseUrl)),
      explained: false,
    };
  }

  return {
    unmappable: unmappableList,
    matchingAnchor(
      importer: string,
      specifier: string,
      kind: SpecifierKind = "both",
    ): string | null {
      const { candidates, explained } = expandSpecifier(
        importer,
        specifier,
        kind,
      );
      for (const candidate of candidates) {
        const forms = new Set([
          withoutSourceExtension(candidate),
          withoutSourceExtension(posix.join(candidate, "index")),
        ]);
        for (const { target, stem } of goneStems) {
          for (const form of forms) {
            // The reverse — candidate above the gone file — would claim every
            // importer of a package root for any deleted file inside the package.
            if (form === stem || form.startsWith(`${stem}/`)) {
              return target;
            }
          }
        }
      }
      const importerExt = extname(importer).toLowerCase();
      if (
        !explained &&
        (hasScriptParts(importer) ||
          (importerExt !== ".json" &&
            SOURCE_EXTENSIONS.includes(importerExt))) &&
        !isExplainedNoise(specifier)
      ) {
        const onDisk = candidates.some((candidate) =>
          candidateExistsOnDisk(resolvedRoot, candidate),
        );
        if (!onDisk) {
          const entry = `${specifier} (${importer})`;
          if (!unmappableSeen.has(entry)) {
            unmappableSeen.add(entry);
            unmappableList.push(entry);
          }
        }
      }
      return null;
    },
  };
}

interface WorkspacePackage {
  readonly name: string;
  readonly dirRel: string;
  readonly main: string | undefined;
  readonly exports: unknown;
}

/** Which one it is depends on their order and on the files that exist; for matching, a superset is safe. */
function conditionTargets(
  value: unknown,
  conditions: ReadonlySet<string>,
): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) {
    return value.flatMap((entry) => conditionTargets(entry, conditions));
  }
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    return Object.keys(record)
      .filter((key) => key === "default" || conditions.has(key))
      .flatMap((key) => conditionTargets(record[key], conditions));
  }
  return [];
}

function packageBaseName(specifier: string): string {
  const parts = specifier.split("/");
  return specifier.startsWith("@") && parts.length > 1
    ? `${parts[0]}/${parts[1]}`
    : (parts[0] ?? specifier);
}

function matchPatternMap(
  map: Record<string, unknown>,
  specifier: string,
  conditions: ReadonlySet<string>,
): string[] {
  let best:
    | { capture: string; prefixLength: number; target: unknown }
    | undefined;
  for (const [pattern, target] of Object.entries(map)) {
    const star = pattern.indexOf("*");
    if (star === -1) {
      if (pattern === specifier) return conditionTargets(target, conditions);
      continue;
    }
    const prefix = pattern.slice(0, star);
    const suffix = pattern.slice(star + 1);
    if (!specifier.startsWith(prefix) || !specifier.endsWith(suffix)) continue;
    if (best === undefined || prefix.length > best.prefixLength) {
      best = {
        capture: specifier.slice(
          prefix.length,
          specifier.length - suffix.length,
        ),
        prefixLength: prefix.length,
        target,
      };
    }
  }
  if (best === undefined) return [];
  return conditionTargets(best.target, conditions).map((target) =>
    target.replace("*", best.capture),
  );
}

function workspaceExportTarget(
  pkg: WorkspacePackage,
  rest: string,
  conditions: ReadonlySet<string>,
): string[] {
  const exp = pkg.exports;
  if (typeof exp === "string") return rest === "" ? [exp] : [];
  if (Array.isArray(exp)) {
    return rest === "" ? conditionTargets(exp, conditions) : [];
  }
  if (typeof exp !== "object" || exp === null) return [];
  const record = exp as Record<string, unknown>;
  const keys = Object.keys(record);
  if (!keys.some((key) => key.startsWith("."))) {
    return rest === "" ? conditionTargets(record, conditions) : [];
  }
  const key = rest === "" ? "." : `./${rest}`;
  if (key in record) return conditionTargets(record[key], conditions);
  let best:
    | { capture: string; prefixLength: number; target: unknown }
    | undefined;
  for (const pattern of keys) {
    const star = pattern.indexOf("*");
    if (star === -1) continue;
    const prefix = pattern.slice(0, star);
    const suffix = pattern.slice(star + 1);
    if (!key.startsWith(prefix) || !key.endsWith(suffix)) continue;
    if (best === undefined || prefix.length > best.prefixLength) {
      best = {
        capture: key.slice(prefix.length, key.length - suffix.length),
        prefixLength: prefix.length,
        target: record[pattern],
      };
    }
  }
  if (best === undefined) return [];
  return conditionTargets(best.target, conditions).map((target) =>
    target.replace("*", best.capture),
  );
}

function reverseResolverClosure(
  root: string,
  files: Set<string>,
  seeds: readonly string[],
  depth: number,
  specifierIndex: SpecifierIndex,
  gone: ReadonlySet<string> = NO_PATHS,
  matcher?: GonePathMatcher,
): Set<string> {
  const seen = new Set(seeds);
  let frontier = [...seeds];
  if (frontier.length === 0) return seen;
  const resolver = getRuntimeModuleResolver();
  const resolved = new ResolutionCache();
  const goneMatcher =
    gone.size > 0 ? (matcher ?? createGonePathMatcher(root, gone)) : undefined;
  for (let hop = 0; hop < depth && frontier.length > 0; hop++) {
    const found = new Set<string>();
    addResolverImporters(
      root,
      found,
      frontier,
      specifierIndex,
      resolver,
      resolved,
      gone,
      goneMatcher,
    );
    const next: string[] = [];
    for (const candidate of found) {
      if (seen.has(candidate)) continue;
      seen.add(candidate);
      files.add(candidate);
      next.push(candidate);
    }
    frontier = next;
  }
  return seen;
}

function specifiersOf(
  root: string,
  relPath: string,
  specifierIndex: SpecifierIndex,
): readonly ScannedImport[] {
  const indexed = specifierIndex.get(relPath);
  if (indexed !== undefined) return indexed;
  const source = readTextFile(root, relPath);
  return source === undefined ? [] : importSpecifiers(relPath, source);
}

interface CandidateHints {
  readonly stems: ReadonlySet<string>;
  readonly directories: ReadonlySet<string>;
}

function candidateHints(targets: readonly string[]): CandidateHints {
  const stems = new Set<string>();
  const directories = new Set<string>();
  for (const target of targets) {
    const extension = /\.d\.[cm]?ts$/.exec(target)?.[0] ?? extname(target);
    const stem = basename(target, extension).toLowerCase();
    if (stem.length > 0) stems.add(stem);
    for (const directory of dirname(target).toLowerCase().split("/")) {
      directories.add(directory);
    }
  }
  return { stems, directories };
}
function isImportCandidate(specifier: string, hints: CandidateHints): boolean {
  if (!specifier.startsWith("./") && !specifier.startsWith("../")) return true;
  // Case-mismatched specifiers still resolve on case-insensitive filesystems,
  // so hints are compared folded.
  const lowered = specifier.toLowerCase();
  for (const stem of hints.stems) {
    if (lowered.includes(stem)) return true;
  }
  if (specifier.endsWith("/")) return true;
  const trimmed = specifier.replace(/\/+$/u, "");
  const last = trimmed.slice(trimmed.lastIndexOf("/") + 1).toLowerCase();
  return (
    last === "" || last === "." || last === ".." || hints.directories.has(last)
  );
}

export class ResolutionCache {
  private readonly cache = new Map<string, string | null>();

  resolve(
    resolver: ReturnType<typeof getRuntimeModuleResolver>,
    absoluteImporter: string,
    specifier: string,
    kind: ImportKind,
  ): string | null {
    // `extensionAlias` is chosen from the importer's own extension
    // (`src/resolver.ts`), so a `.ts` and a `.js` importer in one directory
    // resolving the same specifier can land on different files.
    // Two of them can also belong to tsconfigs with other `customConditions`.
    const key = [
      kind,
      importerKind(absoluteImporter),
      dirname(absoluteImporter),
      specifier,
      ...resolver.conditionsFor(absoluteImporter),
    ].join("\u0000");
    const cached = this.cache.get(key);
    if (cached !== undefined) return cached;
    const resolved = resolver.resolveModuleSpecifier(
      absoluteImporter,
      specifier,
      kind,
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

export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (match) => `\\${match}`);
}

function chunked<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}
