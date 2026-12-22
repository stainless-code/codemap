import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import { basename, dirname, extname, posix, resolve } from "node:path";

import { createDiskSpelling } from "../disk-spelling";
import { discoverWorkspaceRoots } from "../group-by";
import {
  canonicalFsPath,
  pathEscapesProjectRoot,
  pathTraversesSymlinkOutsideRoot,
  projectRelativePathFromResolved,
} from "../path-containment";
import { getRuntimeModuleResolver, importerKind } from "../resolver";
import { getCodemapConfig, getTsconfigPath } from "../runtime";
import type { CodemapDatabase } from "../sqlite-db";
import { openCodemapDatabase } from "../sqlite-db";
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
import {
  ownImportLacksSourceEdge,
  ownPackagesOnDisk,
  packageNameOfSpecifier,
} from "./rename-modules";

/**
 * How usable the planner found the configured index. Text output distinguishes
 * the states: an absent index, an index that predates the planner tables, and
 * a read-only open failure all fall back to a text scan, but they call for
 * different fixes.
 */
export type PlannerIndexStatus =
  | "used"
  | "no-index"
  | "incomplete-index"
  | "unreadable-index"
  /** The index is behind the checkout (or its resolver inputs). */
  | "stale-index"
  /** The index predates the `calls.provenance` column the walk filters on. */
  | "legacy-index"
  /** The plan was resolved without looking (whole-repo, or no anchor value). */
  | "unprobed";

/**
 * One anchor value the plan could not use, and why. The text renderer turns
 * each kind into its own sentence — "outside the root" and "not a file" are
 * different user mistakes, and a bare `rejected` / `missing` pair could not say
 * which one happened.
 */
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

/**
 * Why a `full` plan is full.
 *
 * - `global` — the recipe is whole-repo by design.
 * - `no-anchor-value` — no anchor value was supplied, so the run reads the
 *   repository whole.
 * - `unresolved-imports` — a deleted anchor's importers include a bare
 *   specifier no project mapping expands, so a scoped index could silently
 *   under-cover the run.
 * - `anchors-rejected` — the caller supplied anchor values, but every one was
 *   dropped (outside the root, missing, a directory, a dead symlink).
 * - `transitive-needs-index` — the recipe walks a graph past the anchor's one
 *   hop, which the planner can only read from an existing index; without one it
 *   reports `full` rather than a scope that under-covers the run.
 * - `name-predicate-not-exact` — the recipe matches the anchored name with a
 *   pattern (`LIKE`, `IN`, …), so the exact-name lookup the planner performs
 *   would miss files the run returns.
 * - `name-not-searchable` — the index can store this name for a file whose text
 *   does not contain it, so a text search cannot find every file.
 * - `name-too-common` — so many files mention the name that a full index is as
 *   fast, and answers every later run too.
 * - `calls-without-provenance` — the index's `calls` table predates
 *   `provenance`; the recipe's call walk filters on it, so the planner cannot
 *   reproduce the walk.
 */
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

/**
 * The file set a scoped index would need for one recipe run.
 *
 * `mode: "full"` means the recipe cannot be answered from a partial index:
 * the recipe is anchored on `global`, the run supplied no usable anchor value,
 * or the recipe's graph walk needs an index that is not there. Every `full`
 * plan carries no files.
 */
export interface QueryPlan {
  anchor: RecipeAnchor;
  mode: "scoped" | "full";
  files: string[];
  /**
   * Why a `full` plan is full. Not emitted in `--json` — the shape there is
   * exactly `{anchor, mode, files}`.
   */
  fullReason?: PlanFullReason | undefined;
  /** Anchor values that were supplied but could not be planned. */
  notes: PlanNote[];
  /** What the planner found at the configured database path. */
  index: PlannerIndexStatus;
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
  /**
   * The recipe's declared planner hints (`plan_scope`, `plan_depth_param`,
   * `plan_prefix`). Absent → one hop, exact paths: the pre-hint behaviour.
   */
  plan?: RecipePlanHints | undefined;
  /** See `PreparedQueryScope.mentionsOnly`: the plan needs no import hop. */
  mentionsOnly?: boolean | undefined;
  /** The include set, when the caller has already collected it. */
  includedFiles?: readonly string[] | undefined;
  /** Test seam: defaults to the runtime config values. */
  root?: string | undefined;
  databasePath?: string | undefined;
  /**
   * Whether the run would refresh a stale index. Defaults to the resolved
   * config: with auto-index on, the plan never writes and falls back to the
   * disk scan; with it off, the run itself reads the stale index, so the plan
   * does too.
   */
  autoIndex?: boolean | undefined;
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
 * Work out which project files a scoped planner would index for a recipe run.
 * Never indexes, never writes: reads the existing index when present and
 * otherwise falls back to a whole-word text scan over the include set.
 *
 * The plan covers what the run reads, not just the anchor:
 *
 * - `symbol`: files declaring the identifier, plus every file the recipe's
 *   name-keyed tables hold for it, plus the recipe's declared graph walk
 *   (`plan_scope`: one import hop by default; the call graph, or the
 *   `type_heritage` chain, to `plan_depth_param`).
 * - `file`: the paths themselves — exact, or every included file under a
 *   `plan_prefix` param — plus their imports and importers, or the reverse
 *   dependency closure to `plan_depth_param` for `plan_scope: importers`.
 * - `global`, or no anchor value: `full` — the recipe is never answerable
 *   from a partial index.
 *
 * A graph walk past one hop needs the persisted edges, so with no usable index
 * the plan is `full` with `transitive-needs-index` rather than a scope the run
 * would outgrow.
 */
export function buildQueryPlan(opts: BuildQueryPlanOpts): QueryPlan {
  if (opts.anchor === "global") {
    return fullPlan("global", "global", [], "unprobed");
  }
  const config = getCodemapConfig();
  const root = resolve(opts.root ?? config.root);
  const databasePath = opts.databasePath ?? config.databasePath;
  const autoIndex = opts.autoIndex ?? config.autoIndex;
  if (opts.anchor === "file") {
    return buildFilePlan(root, databasePath, opts.params, opts.plan, autoIndex);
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

/** Anchor values as supplied, split by how the recipe's SQL treats them. */
interface FileAnchorSelection {
  /** Exact paths, verified to be files in the project. */
  targets: string[];
  /** `plan_prefix` values: SQL treats these as `LIKE <value> || '%'`. */
  prefixes: string[];
  notes: PlanNote[];
  /** Anchor values the caller supplied (before any validation). */
  supplied: number;
  /** Anchor values dropped with a note. */
  dropped: number;
  /**
   * Exact paths absent from disk, kept with the value as supplied: the
   * persisted index can still hold their edges (a file deleted after the last
   * index), and `affected-tests` reads those edges.
   */
  missing: { value: string; relPath: string }[];
}

/**
 * `true` when a seed lies in one of the project's own packages and some
 * file imports that package by name without an edge to its source
 * (unresolved, or resolved to build output). A scoped index built from
 * resolver edges would silently drop those importers, so the plan widens
 * to full and the run's own scan names the package instead.
 */
function hasOwnPackageGap(
  root: string,
  seeds: readonly string[],
  specifierIndex: ReadonlyMap<string, readonly string[]>,
): boolean {
  const packages = ownPackagesOnDisk(root);
  if (packages.size === 0) return false;
  const inside = (directory: string, file: string): boolean =>
    directory === "." || file === directory || file.startsWith(`${directory}/`);
  const relevant = new Map(
    [...packages].filter(([, pkg]) =>
      seeds.some((seed) => inside(pkg.directory, seed)),
    ),
  );
  if (relevant.size === 0) return false;
  const resolver = getRuntimeModuleResolver();
  const resolved = new ResolutionCache();
  for (const [file, specs] of specifierIndex) {
    for (const specifier of specs) {
      const pkg = relevant.get(packageNameOfSpecifier(specifier));
      if (pkg === undefined) continue;
      const rel = resolved.resolve(resolver, resolve(root, file), specifier);
      if (ownImportLacksSourceEdge(pkg, specifier, rel)) return true;
    }
  }
  return false;
}

function buildFilePlan(
  root: string,
  databasePath: string,
  params: RecipeParamValues | undefined,
  plan: RecipePlanHints | undefined,
  autoIndex: boolean,
): QueryPlan {
  const anchors = selectFileAnchors(root, params, plan);
  let probe = probePlannerIndex(databasePath, filePlanTables(anchors));
  probe = discardPartialProbe(probe);
  if (
    autoIndex &&
    probe.db !== undefined &&
    inspectPlanIndex(probe.db) === "stale"
  ) {
    // A preview must not write: do not refresh the index here. Fall back to
    // the disk scan, which sees the checkout the refreshed run would see.
    closeQuietly(probe.db);
    probe = { status: "stale-index" };
  }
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
      // Anchors gone from disk that no index row covers have no rows of their
      // own, but the run still reads the edges pointing at them: a deletion's
      // affected tests are exactly the files whose specifier names the deleted
      // path. They seed the walk without becoming planned files.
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
      // One matcher for the whole plan: what it cannot expand must widen
      // the plan to full, or a scoped run would silently drop those
      // importers (and the run's own scan would never see them).
      const goneMatcher =
        goneSet.size > 0 ? createGonePathMatcher(root, goneSet) : undefined;
      let diskSpecifiers: ReadonlyMap<string, readonly string[]> | undefined;
      const specifiers = (): ReadonlyMap<string, readonly string[]> =>
        (diskSpecifiers ??= scanImportSpecifiers(
          root,
          collectFiles(runtimeIndexContext()),
        ));
      const scope = plan?.scope ?? "neighbours";
      if (scope !== "neighbours") {
        if (db !== undefined) {
          if (scope === "importers") {
            const depth = planDepth(plan, params);
            const closure = reverseDependencyClosure(db, walkSeeds, depth);
            for (const file of closure.keys()) {
              // The walk returns its seeds too; a gone anchor is a read path,
              // not a file a scoped index can write.
              if (goneSet.has(file)) continue;
              files.add(file);
            }
          }
        } else if (scope === "importers") {
          // The reverse walk the recipe performs is a prefilter-and-resolve
          // step repeated per hop; without persisted edges it runs on disk.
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
        // The index-backed branches never consulted the matcher: ask it
        // about every specifier on disk so an unmappable one widens the plan
        // instead of silently scoping the importer out.
        for (const [file, specs] of specifiers()) {
          for (const specifier of specs)
            goneMatcher.matchingAnchor(file, specifier);
        }
      }
      if (
        (goneMatcher !== undefined && goneMatcher.unmappable.length > 0) ||
        hasOwnPackageGap(root, walkSeeds, specifiers())
      ) {
        return fullPlan(
          "file",
          "unresolved-imports",
          anchors.notes,
          probe.status,
        );
      }
      if (rejected && files.size === 0) {
        // Every supplied value is a deleted path and nothing in the tree names
        // one: there is no file set to scope, so the run needs the whole repo.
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
        files: [...files].sort(),
        notes: anchors.notes,
        index: probe.status,
      };
    });
  } finally {
    db?.close();
  }
}

/**
 * Tables a file plan reads: `dependencies` for either hop, and `files` when the
 * plan expands a prefix or looks up a deleted anchor's persisted rows.
 */
function filePlanTables(anchors: FileAnchorSelection): string[] {
  const tables = ["dependencies"];
  if (anchors.prefixes.length > 0 || anchors.missing.length > 0) {
    tables.push("files");
  }
  return tables;
}

/**
 * Re-admit a supplied path that is gone from disk but still in the index. Its
 * edges are what the recipe walks, so dropping the seed would under-cover the
 * run `affected-tests` answers from those same persisted rows.
 */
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

/** Paths the index still holds rows for: in `files`, or at either edge end. */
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

/**
 * Classify every supplied file-anchor value. A `plan_prefix` param is a SQL
 * path prefix (`file_path LIKE value || '%'`), so it is never resolved as one
 * path: an exact-path param naming a directory is reported and dropped, while
 * a prefix is expanded by {@link addPrefixMatches}.
 */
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

function classifyExactPath(
  root: string,
  path: string,
  selection: FileAnchorSelection,
): void {
  const absolute = resolve(root, path);
  // Lexical first; the canonicalized retry covers a root reached through a
  // symlinked prefix (`/tmp` on macOS), where one file spells two ways.
  const requested =
    projectRelativePathFromResolved(root, absolute) ??
    projectRelativePathFromResolved(
      canonicalFsPath(root),
      canonicalFsPath(absolute),
    );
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
  // `relPath === ""` is the project root itself: a directory, like any other.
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

/**
 * Expand each prefix to every included file it names. Mirrors the recipes'
 * `file_path LIKE <param> || '%'` — see {@link prefixMatcher} — so a prefix
 * with no match is reported instead of silently planning nothing.
 */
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
 * Matcher for SQLite `path LIKE <prefix> || '%'`, the predicate these recipes
 * run: ASCII letters fold case, `%` and `_` in the value are wildcards, and
 * every other character (backslash included) is literal.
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

/** SQLite's `LIKE` folds ASCII letters only; every other code point is exact. */
function asciiLower(value: string): string {
  return value.replace(/[A-Z]/g, (char) => char.toLowerCase());
}

/** Every project file the index (or, without one, the include set) holds. */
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
    // The recipe matches more names than the anchor's exact value, so the
    // exact-name tables the planner reads cannot enumerate the files.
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
  if (
    autoIndex &&
    probe.db !== undefined &&
    inspectPlanIndex(probe.db) === "stale"
  ) {
    // See buildFilePlan: a preview never refreshes the index, it stops
    // trusting it. A stale graph walk then reports `full` rather than a
    // closure missing rows the next index run would add.
    closeQuietly(probe.db);
    probe = { status: "stale-index" };
  }
  const db = probe.db;
  try {
    return readSnapshot(db, () => {
      if (db === undefined) {
        // A by-name recipe is answerable from a text scan; a graph walk is not.
        if (scope !== "neighbours") {
          return fullPlan("symbol", "transitive-needs-index", [], probe.status);
        }
        if (mentionsOnly === true) {
          if (!names.every(isSearchable)) {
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
        // indistinguishable from a declaration, so this is a superset of the
        // declarations the indexed path hops from.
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
        // `symbol-neighborhood` also reports one-hop file dependencies of the
        // declaring files; the call walk does not cover those.
        addIndexNeighbours(db, files, [...declarations]);
      } else if (scope === "ancestors" || scope === "descendants") {
        for (const file of typeHeritageClosureFiles(db, names, depth, scope)) {
          files.add(file);
        }
      } else {
        // One hop out from where the identifier is declared; the name-keyed
        // tables already list every file that mentions it, so hopping from
        // those too would only pull in unrelated neighbours of call sites.
        addIndexNeighbours(db, files, [...declarations]);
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

const IDENTIFIER = /^#?[\p{ID_Start}$_][\p{ID_Continue}$]*$/u;

/**
 * `true` when a file can hold `name` only if its source spells it out.
 * `import x from "…"` is stored as an import of `default`, a word the file does
 * not contain.
 */
function isSearchable(name: string): boolean {
  return IDENTIFIER.test(name) && name !== "default";
}

/**
 * Hop budget for the recipe's declared graph walk: the bound value of its
 * `plan_depth_param`, else one hop — the planner's default before any recipe
 * declared a walk.
 */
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

/**
 * Tables a symbol plan reads: `symbols` for the declarations, the name-keyed
 * tables its SQL reads, and the graph table its declared walk traverses.
 */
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
    // `calls` walks the call graph, then one import hop from the declarations.
    if (scope === "calls") tables.add("calls");
    tables.add("dependencies");
  }
  return [...tables];
}

/**
 * Open the existing index read-only, or report why it cannot be used. A plan
 * must never create or migrate a DB, and a failed probe must not leave its
 * connection open. `tables` is what the selected plan actually reads: additive
 * tables do not bump the schema version, so an index written before one of
 * them existed keeps its version and is never rebuilt — checking only the two
 * core tables would then hand the plan a raw `no such table`. `requiredColumns`
 * covers the same gap for additive columns (an old `calls` without
 * `provenance`), which a table-name probe cannot see. Callers must `close()` a
 * returned handle.
 */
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
    // Hand the handle to the caller before leaving the guarded block, so a
    // later throw cannot close a connection that is still in use.
    db = undefined;
    return { status: "used", db: open };
  } catch {
    closeQuietly(db);
    return { status: "unreadable-index" };
  }
}

/**
 * Drop a probe whose index is only partially covered.
 *
 * A partial index holds the files earlier scoped runs covered, and its
 * `dependencies` rows describe those files alone. Trusting them for a closure
 * silently under-covers every other anchor — with automatic indexing off there
 * is no refresh to fill the gap — so a partial index is never a planning source
 * for a graph walk. It is treated like a stale index: close it, and let the
 * plan fall back to the on-disk walk (or report `full` when the walk needs
 * persisted edges).
 */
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
        // `ESCAPE` because the anchor value is an identifier, not a pattern:
        // `foo_bar` must not also match `fooXbar`.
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

/** `true` when `sql` reads `table` in a FROM or JOIN clause. */
function readsTable(sql: string, table: string): boolean {
  const name = escapeRegExp(table);
  const tick = String.fromCharCode(0x60);
  // Project recipes quote `references` (a SQL keyword) and may quote any table
  // with double quotes, backticks, or brackets. The lookahead replaces `\b` so
  // a closing quote followed by whitespace still matches.
  const pattern = `\\b(?:from|join)\\s+(?:\\w+\\.)?(?:\\[${name}\\]|"${name}"|${tick}${name}${tick}|${name})(?![\\w$])`;
  return new RegExp(pattern, "i").test(sql);
}

/**
 * `true` when every name predicate the recipe's SQL applies to a table the
 * planner reads is exact equality (`column = ?`). A `LIKE`, `IN`, `GLOB`, or
 * range predicate matches names the planner's exact lookup would miss, so it
 * must fall back to `full` rather than plan a subset of the run's files.
 */
function namePredicatesAreExact(sql: string): boolean {
  const sources = [{ table: "symbols", column: "name" }, ...NAME_KEYED_SOURCES];
  for (const source of sources) {
    if (!readsTable(sql, source.table)) continue;
    if (!namePredicateIsExact(sql, source.column)) return false;
  }
  return true;
}

/**
 * Column references for `column`: bare, table-qualified, or quoted the way
 * SQLite allows (`"name"`, `[name]`, `` `name` ``).
 */
function columnReferencePattern(column: string): RegExp {
  const name = escapeRegExp(column);
  const tick = String.fromCharCode(0x60);
  const qualifier = String.raw`(?:[A-Za-z_][\w$]*\s*\.\s*)*`;
  const quoted = String.raw`(?:${name}|"${name}"|\[${name}\]|${tick}${name}${tick})`;
  return new RegExp(String.raw`(?<![\w$])${qualifier}${quoted}(?![\w$])`, "gi");
}

/** Comparison and clause boundaries the name scan stops at. */
const NAME_COMPARISON =
  /^(?:<>|!=|<=|>=|=|<|>|(?:NOT\s+)?(?:LIKE|GLOB|MATCH|REGEXP|BETWEEN|IN|IS)(?![\w$]))/i;
const NAME_CLAUSE_END =
  /^(?:FROM|WHERE|SELECT|AND|OR|ON|JOIN|USING|GROUP|ORDER|HAVING|LIMIT|AS|UNION|THEN|WHEN|ELSE|END|SET|ASC|DESC)(?![\w$])/i;

/**
 * `true` only for the conservative shapes the planner's exact-name lookup
 * reproduces: the column is a bare operand of `=` or of an `IN` list of
 * placeholders. Everything else — a function (`upper(name)`), a `COLLATE`, a
 * pattern or range operator, a subquery `IN`, `IS NOT NULL` — compares names a
 * plain equality never yields, so the plan must fall back to `full`.
 *
 * An occurrence that reaches a clause boundary with no comparison at all is not
 * a predicate (select list, `ORDER BY`, a CTE column list): it cannot widen the
 * file set, so it does not disqualify the plan.
 */
function namePredicateIsExact(sql: string, column: string): boolean {
  // String literals can spell a column name; they are values, not references.
  const stripped = sql.replace(/'(?:[^']|'')*'/g, "''");
  for (const match of stripped.matchAll(columnReferencePattern(column))) {
    const after = match.index + match[0].length;
    if (!nameOccurrenceIsExact(stripped, match.index, after)) return false;
  }
  return true;
}

/**
 * `true` when the reference at `at` is one the exact-name lookup reproduces.
 *
 * A bare column compared with `=` to a value, or with `IN` to a list of
 * placeholders, is exact. A column wrapped in an expression is exact only for
 * the guard shape the shipped graph walks use — `instr(visited, … || name || …)
 * = 0` — where the column is not the value the guard inspects and the
 * comparison is against something other than a bound value or literal.
 * Everything else is a name filter the lookup cannot reproduce.
 */
function nameOccurrenceIsExact(
  sql: string,
  at: number,
  after: number,
): boolean {
  const { insideParens, earlierArgument } = enclosingParens(sql, at);
  let depth = 0;
  // Anything between the column and a comparison means the column is part of a
  // larger expression: `upper(name) = ?`, `name COLLATE NOCASE = ?`.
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
      // Either closes a group inside the operand, or leaves the group the
      // column sits in — `count(name)`, `coalesce(name, x)`.
      if (depth > 0) depth -= 1;
      expression = true;
      continue;
    }
    if (char === ";") return true;
    if (char === ",") {
      // At the top level a comma ends the expression the column belongs to,
      // unless it separates arguments of the call the column sits in.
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
      // The column sits inside an expression, so the comparison judges the
      // expression's result, not the name. A comparison against the bound value
      // (or a literal) matches names the exact lookup misses, as
      // `upper(name) = ?` does. A guard that filters on something else —
      // `instr(path, … || name || …) = 0` — leaves it complete, but only while
      // the column is not itself the value the guard inspects, as it would be
      // in `instr(name, 'x') = 0`.
      return (
        operator === "=" && !COMPARES_TO_VALUE.test(operand) && earlierArgument
      );
    }
    expression = true;
  }
  return true;
}

/** `true` when a comparison's right operand is a bound value or a literal. */
const COMPARES_TO_VALUE = /^\s*(?:\?|'')/;

/**
 * `true` when a comparison's right operand is a value — a placeholder, a
 * literal, or a column — rather than an expression (`upper(?)`), a subquery, or
 * a group, any of which could compare the column to names the anchor misses.
 */
function isValueOperand(rest: string): boolean {
  return !/^\s*\(|^\s*[A-Za-z_][\w$]*\s*\(/u.test(rest);
}

/**
 * The parenthesis the reference at `at` sits in, if any, and whether another
 * argument precedes the reference inside it: `instr(path, name)` rather than
 * `instr(name, …)`. Scanned backwards, so a `)` opens a nested group and the
 * enclosing `(` ends the search.
 */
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

/** `true` when an `IN` operand is nothing but bind placeholders. */
function isPlaceholderList(rest: string): boolean {
  return /^\s*\(\s*\?(?:\s*,\s*\?)*\s*\)/u.test(rest);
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
 * Reverse `dependencies` closure: every file that transitively imports one of
 * `seeds`, within `depth` hops — the walk `affected-tests` performs. Breadth
 * first in JS (one `IN` query per level) rather than a recursive CTE. It keeps
 * each file once; the recipe's SQL keeps one row per file and depth. Both reach
 * the same files within the depth cap. Returns each file's shortest depth.
 */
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

/** Files declaring `names`, and the names first discovered by this call. */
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

/**
 * Bidirectional `calls` closure to `depth` hops: the files that declare each
 * reached name, and the file that records each traversed edge. An edge can be
 * recorded in a file that declares neither endpoint (a top-level `<module>`
 * call), and a scoped index needs that row for the run's walk to reach the
 * same names.
 */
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
               AND (provenance IS NULL OR provenance = 'ast')
           UNION
           SELECT DISTINCT caller_name AS name, file_path FROM calls
             WHERE callee_name IN (${placeholders})
               AND (provenance IS NULL OR provenance = 'ast')`,
        )
        .all(...chunk, ...chunk);
      for (const row of rows) {
        discovered.push(row.name);
        files.add(row.file_path);
      }
    }
    frontier = collectSymbolFiles(db, discovered, seen, files);
  }
  return files;
}

/**
 * `type_heritage` chain walk from the declaring names to `depth` hops, mapped
 * back to declaring files — the walk `type-ancestors` / `type-descendants`
 * perform. The recipe matches each hop on `(name, file)`; the planner matches
 * on the name alone, which can only widen the file set (a same-named type in
 * another file walks a chain the run does not), never narrow it.
 */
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

/** Measured: past a quarter of a larger repo, a full index takes no longer. */
function isTooCommon(mentions: number, included: number): boolean {
  return mentions > 200 && mentions > included / 4;
}

const CHARACTER_ESCAPE =
  /\\(?:u\{([0-9a-f]{1,6})\}|u([0-9a-f]{4})|x([0-9a-f]{2}))/gi;

/** Included files whose text, read as written or unescaped, has one of `names`. */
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
  const patterns = names.map(wholeWordPattern);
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

/**
 * Whitespace and JS comments allowed between a specifier keyword, its call
 * parenthesis, and its string literal. Each iteration consumes one whitespace
 * character, one whole block comment, or a line comment through the end of its
 * line, so there is exactly one way to match a run of whitespace, comments or
 * slashes, and no exponential number of partitions to backtrack through.
 */
const SPECIFIER_TRIVIA = String.raw`(?:\s|/\*(?:[^*]|\*(?!/))*\*/|//[^\r\n]*(?![^\r\n]))*`;

/**
 * Matches static/re-export `from "…"`, bare `import "…"`, `import("…")`,
 * `require("…")`, and the same with comments between the keyword, the call
 * parenthesis, and the string literal.
 */
const SPECIFIER_PATTERN = new RegExp(
  String.raw`(?:\bfrom\b|\bimport\b|\brequire\b)` +
    SPECIFIER_TRIVIA +
    String.raw`\(?` +
    SPECIFIER_TRIVIA +
    String.raw`["']([^"'\r\n]+)["']`,
  "g",
);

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
 *
 * That is the fallback's cost: every bare specifier of every include file
 * goes through `oxc-resolver`, because nothing short of resolving can tell an
 * alias from a package name. An alias-free project cannot be detected cheaply
 * enough to be worth a prefilter that could silently under-plan a scope, so
 * the docs say to build the index first when planning a large repository.
 */
function addResolverNeighbours(
  root: string,
  files: Set<string>,
  targets: readonly string[],
  specifierIndex: ReadonlyMap<string, readonly string[]>,
  gone: ReadonlySet<string> = NO_PATHS,
  matcher?: GonePathMatcher,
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

/**
 * Files among the scanned specifiers that resolve to one of `targets` — the
 * importer half of {@link addResolverNeighbours}, shared with the multi-hop
 * reverse walk {@link reverseResolverClosure}. The prefilter is the same one:
 * a relative specifier must mention a target's stem or directory, while a bare
 * specifier may be a path alias, so it always resolves.
 */
function addResolverImporters(
  root: string,
  files: Set<string>,
  targets: readonly string[],
  specifierIndex: ReadonlyMap<string, readonly string[]>,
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
    for (const specifier of specifiers) {
      if (!isImportCandidate(specifier, hints)) continue;
      const path = resolved.resolve(resolver, absolute, specifier);
      if (path !== null && targetSet.has(path)) {
        files.add(candidate);
        break;
      }
      // A deleted anchor resolves to nothing, so the resolver cannot confirm
      // its importers. Expand the specifier through the project's mappings
      // and compare with the deleted paths instead: the prefilter already
      // ruled out a relative specifier that cannot name one. Consulted even
      // when the resolver resolved the specifier elsewhere: another
      // condition target may be the deleted file.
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

/** A path set no caller passes: the prefilter's "nothing is deleted" default. */
const NO_PATHS: ReadonlySet<string> = new Set<string>();

/** Source extensions a specifier may name a `.ts`/`.js` target with. */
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

/** `path` without a source extension, so `.js`, `.ts`, and `.d.ts` forms compare equal. */
function withoutSourceExtension(path: string): string {
  const lower = path.toLowerCase();
  for (const compound of [".d.ts", ".d.mts", ".d.cts"]) {
    if (lower.endsWith(compound)) return path.slice(0, -compound.length);
  }
  const ext = extname(path).toLowerCase();
  return SOURCE_EXTENSIONS.includes(ext) ? path.slice(0, -ext.length) : path;
}

/**
 * Matches specifiers against paths that are gone from disk.
 *
 * The module resolver reads the filesystem, so it cannot confirm an import
 * of a deleted file. Instead the specifier is expanded through the mapping
 * the project itself declares — tsconfig `paths`/`baseUrl` (following
 * `extends`), the nearest `package.json` `imports`, and workspace package
 * names — and the expansion is compared with the gone paths. Builtins and
 * non-workspace packages never expand. A specifier that looks like a project
 * alias (a `#` import, or a bare name under a declared alias prefix) but has
 * no expansion is recorded in {@link GonePathMatcher.unmappable} so the
 * caller can say the answer may be incomplete.
 */
/** How a specifier was written, for `imports`/`exports` condition choice. */
export type SpecifierKind = "import" | "require" | "both";

export interface GonePathMatcher {
  /** The gone path `specifier` in `importer` names, or `null`. */
  matchingAnchor(
    importer: string,
    specifier: string,
    kind?: SpecifierKind,
  ): string | null;
  /** Project-looking specifiers with no expansion, as `specifier (importer)`. */
  readonly unmappable: string[];
}

/** Node builtins, with and without the `node:` prefix. */
const BUILTIN_SPECIFIERS: ReadonlySet<string> = new Set(builtinModules);

function isBuiltinSpecifier(specifier: string): boolean {
  return (
    BUILTIN_SPECIFIERS.has(specifier) ||
    BUILTIN_SPECIFIERS.has(specifier.replace(/^node:/u, ""))
  );
}

/**
 * `true` when some import form of `candidate` exists inside the project:
 * the candidate itself, with a source extension, or as a directory index.
 */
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

/** Parse tsconfig/package JSONC: strip comments and trailing commas. */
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

/** A loaded tsconfig's mapping fields, resolved to project-relative dirs. */
interface LoadedTsConfig {
  readonly paths: Record<string, readonly string[]> | undefined;
  /** Directory `paths` patterns resolve against. */
  readonly pathsBase: string;
  readonly baseUrlRel: string | undefined;
}

interface MergedTsConfig {
  paths: Record<string, readonly string[]> | undefined;
  pathsOriginRel: string;
  baseUrlRel: string | undefined;
}

const TSCONFIG_NAMES: readonly string[] = [
  "tsconfig.json",
  "tsconfig.base.json",
  "jsconfig.json",
];

/**
 * Create a matcher expanding specifiers to project-relative candidates
 * without touching the gone targets on disk. Mappings are read lazily per
 * importer directory and cached for the matcher's lifetime.
 */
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
  const tsconfigCache = new Map<string, LoadedTsConfig | undefined>();
  const packageCache = new Map<
    string,
    { dirRel: string; imports: Record<string, unknown> | undefined } | undefined
  >();

  function resolveExtends(fromDirAbs: string, ext: string): string | undefined {
    // Relative chains only: a package `extends` lives in node_modules, and
    // paths inherited from there would expand under it, not the project.
    if (!ext.startsWith("./") && !ext.startsWith("../")) return undefined;
    const base = resolve(fromDirAbs, ext);
    if (existsSync(base)) return base;
    if (existsSync(`${base}.json`)) return `${base}.json`;
    return undefined;
  }

  function mergeTsConfig(
    absFile: string,
    seen: ReadonlySet<string>,
  ): MergedTsConfig {
    const merged: MergedTsConfig = {
      paths: undefined,
      pathsOriginRel: "",
      baseUrlRel: undefined,
    };
    if (seen.has(absFile)) return merged;
    const parsed = readJsonObject(absFile);
    if (parsed === undefined) return merged;
    const chain = new Set(seen);
    chain.add(absFile);
    const configDir = dirname(absFile);
    const ext = parsed.extends;
    const parents = Array.isArray(ext) ? ext : ext !== undefined ? [ext] : [];
    for (const parent of parents) {
      if (typeof parent !== "string") continue;
      const parentAbs = resolveExtends(configDir, parent);
      if (parentAbs === undefined) continue;
      const inherited = mergeTsConfig(parentAbs, chain);
      if (inherited.paths !== undefined) {
        merged.paths = inherited.paths;
        merged.pathsOriginRel = inherited.pathsOriginRel;
      }
      if (inherited.baseUrlRel !== undefined) {
        merged.baseUrlRel = inherited.baseUrlRel;
      }
    }
    const options =
      typeof parsed.compilerOptions === "object" &&
      parsed.compilerOptions !== null
        ? (parsed.compilerOptions as Record<string, unknown>)
        : undefined;
    if (options !== undefined) {
      if (typeof options.baseUrl === "string") {
        merged.baseUrlRel = relOf(resolve(configDir, options.baseUrl));
      }
      if (
        typeof options.paths === "object" &&
        options.paths !== null &&
        !Array.isArray(options.paths)
      ) {
        const paths: Record<string, readonly string[]> = {};
        for (const [pattern, targets] of Object.entries(
          options.paths as Record<string, unknown>,
        )) {
          if (Array.isArray(targets)) {
            paths[pattern] = targets.filter(
              (target): target is string => typeof target === "string",
            );
          }
        }
        merged.paths = paths;
        merged.pathsOriginRel = relOf(configDir);
      }
    }
    return merged;
  }

  let configuredCache: LoadedTsConfig | null | undefined;

  /** The configured `tsconfigPath`, applied to every importer as the resolver does. */
  function configuredTsConfig(): LoadedTsConfig | undefined {
    if (configuredCache !== undefined) return configuredCache ?? undefined;
    let configured: string | null = null;
    try {
      configured = getTsconfigPath();
    } catch {
      configured = null;
    }
    if (configured === null) {
      configuredCache = null;
      return undefined;
    }
    const file = resolve(resolvedRoot, configured);
    if (!existsSync(file)) {
      configuredCache = null;
      return undefined;
    }
    const merged = mergeTsConfig(file, new Set());
    configuredCache = {
      paths: merged.paths,
      pathsBase: merged.baseUrlRel ?? merged.pathsOriginRel,
      baseUrlRel: merged.baseUrlRel,
    };
    return configuredCache;
  }

  function nearestTsConfig(importerDirAbs: string): LoadedTsConfig | undefined {
    const configured = configuredTsConfig();
    if (configured !== undefined) return configured;
    const cached = tsconfigCache.get(importerDirAbs);
    if (cached !== undefined) return cached;
    let result: LoadedTsConfig | undefined;
    let dir = importerDirAbs;
    for (;;) {
      for (const name of TSCONFIG_NAMES) {
        const file = resolve(dir, name);
        if (!existsSync(file)) continue;
        const merged = mergeTsConfig(file, new Set());
        result = {
          paths: merged.paths,
          pathsBase: merged.baseUrlRel ?? merged.pathsOriginRel,
          baseUrlRel: merged.baseUrlRel,
        };
        break;
      }
      if (result !== undefined) break;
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
    if (result !== undefined) tsconfigCache.set(importerDirAbs, result);
    return result;
  }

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

  /**
   * Every named package in the project (workspace or not) plus the union of
   * declared dependency names. Built by one walk that skips `node_modules`
   * and `.git`; symlink-reached workspace dirs from `discoverWorkspaceRoots`
   * are merged in explicitly.
   */
  let installedCache: ReadonlySet<string> | undefined;

  /** Top-level names present in the root `node_modules` (installed packages). */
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

  /** Builtins, Bun specifiers, and declared/installed dependencies need no mapping. */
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
    const tsconfig = nearestTsConfig(importerDirAbs);
    if (specifier.startsWith("#")) {
      const pkg = nearestPackage(importerDirAbs);
      if (pkg?.imports !== undefined) {
        const targets = matchPatternMap(pkg.imports, specifier, kind);
        if (targets.length > 0) {
          return {
            candidates: targets.map((target) =>
              posix.join(pkg.dirRel, target.replace(/^\.\//u, "")),
            ),
            explained: true,
          };
        }
      }
      // A `#/*` tsconfig alias is how many projects spell the same thing.
      if (tsconfig?.paths !== undefined) {
        const matched = matchPaths(tsconfig, specifier);
        if (matched.length > 0) return { candidates: matched, explained: true };
      }
      return { candidates: [], explained: false };
    }
    if (tsconfig?.paths !== undefined) {
      const matched = matchPaths(tsconfig, specifier);
      if (matched.length > 0) return { candidates: matched, explained: true };
    }
    const { packages } = projectPackagesIndex();
    for (const pkg of packages) {
      if (specifier !== pkg.name && !specifier.startsWith(`${pkg.name}/`)) {
        continue;
      }
      const rest = specifier.slice(pkg.name.length).replace(/^\//u, "");
      const candidates = [
        rest === "" ? pkg.dirRel : posix.join(pkg.dirRel, rest),
      ];
      const exported = workspaceExportTarget(pkg, rest, kind);
      for (const target of exported) {
        candidates.push(posix.join(pkg.dirRel, target.replace(/^\.\//u, "")));
      }
      if (exported.length === 0 && rest === "" && pkg.main !== undefined) {
        candidates.push(posix.join(pkg.dirRel, pkg.main.replace(/^\.\//u, "")));
      }
      return { candidates, explained: true };
    }
    if (tsconfig?.baseUrlRel !== undefined) {
      // A baseUrl candidate explains the specifier only when a file is
      // actually there; the recording decision in `matchingAnchor` checks.
      return {
        candidates: [posix.join(tsconfig.baseUrlRel, specifier)],
        explained: false,
      };
    }
    return { candidates: [], explained: false };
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
            // Exact (or index) form, or the gone path is a folder above the
            // candidate. The reverse — candidate above the gone file — would
            // claim every importer of a package root for any deleted file
            // inside the package.
            if (form === stem || form.startsWith(`${stem}/`)) {
              return target;
            }
          }
        }
      }
      // No match. Say so when the specifier is unexplained: bare or `#`,
      // not a builtin (or Bun's), not a declared dependency, and no
      // candidate file exists where the mappings point. Only source files
      // import: a specifier-shaped string in a JSON or Markdown file the
      // include scan picked up is not evidence either way.
      const importerExt = extname(importer).toLowerCase();
      if (
        !explained &&
        importerExt !== ".json" &&
        SOURCE_EXTENSIONS.includes(importerExt) &&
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

/**
 * Targets a condition map selects, in declared order: `node` and the row's
 * `import`/`require` kind first, `default` only when neither is present.
 * Every selected target is returned — for matching, a superset is safe.
 */
function conditionTargets(value: unknown, kind: SpecifierKind): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) {
    return value.flatMap((entry) => conditionTargets(entry, kind));
  }
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    const accepted = (key: string): boolean =>
      key === "node" ||
      (kind === "both" ? key === "import" || key === "require" : key === kind);
    const out: string[] = [];
    for (const key of Object.keys(record)) {
      if (key !== "default" && accepted(key)) {
        out.push(...conditionTargets(record[key], kind));
      }
    }
    if (out.length === 0 && "default" in record) {
      out.push(...conditionTargets(record.default, kind));
    }
    return out;
  }
  return [];
}

/** Package name of a bare specifier: `@scope/name` or the first segment. */
function packageBaseName(specifier: string): string {
  const parts = specifier.split("/");
  return specifier.startsWith("@") && parts.length > 1
    ? `${parts[0]}/${parts[1]}`
    : (parts[0] ?? specifier);
}

/**
 * Targets of the pattern key matching `specifier` in an `imports` map
 * (exact key first, then the longest `*` prefix), capture substituted.
 */
function matchPatternMap(
  map: Record<string, unknown>,
  specifier: string,
  kind: SpecifierKind,
): string[] {
  let best:
    | { capture: string; prefixLength: number; target: unknown }
    | undefined;
  for (const [pattern, target] of Object.entries(map)) {
    const star = pattern.indexOf("*");
    if (star === -1) {
      if (pattern === specifier) return conditionTargets(target, kind);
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
  return conditionTargets(best.target, kind).map((target) =>
    target.replace("*", best.capture),
  );
}

/** Expand a bare specifier through tsconfig `paths`, longest prefix first. */
function matchPaths(tsconfig: LoadedTsConfig, specifier: string): string[] {
  const paths = tsconfig.paths;
  if (paths === undefined) return [];
  const matches: Array<{ prefixLength: number; candidates: string[] }> = [];
  for (const [pattern, targets] of Object.entries(paths)) {
    const star = pattern.indexOf("*");
    let capture: string | undefined;
    if (star === -1) {
      if (pattern !== specifier) continue;
      capture = "";
    } else {
      const prefix = pattern.slice(0, star);
      const suffix = pattern.slice(star + 1);
      if (!specifier.startsWith(prefix) || !specifier.endsWith(suffix))
        continue;
      capture = specifier.slice(
        prefix.length,
        specifier.length - suffix.length,
      );
    }
    matches.push({
      prefixLength: star === -1 ? pattern.length : star,
      candidates: targets.map((target) =>
        posix.normalize(
          posix.join(
            tsconfig.pathsBase === "" ? "." : tsconfig.pathsBase,
            capture === "" ? target : target.replace("*", capture),
          ),
        ),
      ),
    });
  }
  matches.sort((a, b) => b.prefixLength - a.prefixLength);
  return matches[0]?.candidates ?? [];
}

/** The `exports` targets for a package subpath (`rest`), patterns included. */
function workspaceExportTarget(
  pkg: WorkspacePackage,
  rest: string,
  kind: SpecifierKind,
): string[] {
  const exp = pkg.exports;
  if (typeof exp === "string") return rest === "" ? [exp] : [];
  if (Array.isArray(exp)) {
    return rest === "" ? conditionTargets(exp, kind) : [];
  }
  if (typeof exp !== "object" || exp === null) return [];
  const record = exp as Record<string, unknown>;
  const keys = Object.keys(record);
  if (!keys.some((key) => key.startsWith("."))) {
    // Top-level condition map: it is the "." target.
    return rest === "" ? conditionTargets(record, kind) : [];
  }
  const key = rest === "" ? "." : `./${rest}`;
  if (key in record) return conditionTargets(record[key], kind);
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
  return conditionTargets(best.target, kind).map((target) =>
    target.replace("*", best.capture),
  );
}

/**
 * Reverse closure without an index: repeat the importer prefilter and resolver
 * confirmation one hop at a time, to `depth` hops — the walk `affected-tests`
 * performs on `dependencies`. Mirrors {@link reverseDependencyClosure}: the
 * seeds are depth 0, and every importer of a reached file is one hop further.
 * Repeating is what follows barrel files: a barrel imports the anchor, and the
 * next hop resolves the barrel's own specifiers. The include set is scanned
 * once, so the cost is one pass over the tree plus one resolution per
 * candidate specifier per hop.
 */
function reverseResolverClosure(
  root: string,
  files: Set<string>,
  seeds: readonly string[],
  depth: number,
  specifierIndex: ReadonlyMap<string, readonly string[]>,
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
 * Lowercased name fragments a resolving specifier could carry for one of
 * `targets`: the file's own stem, and its parent directory name (for `./auth`
 * → `auth/index.ts`). Both sets are built once per plan, for every importer.
 */
interface CandidateHints {
  readonly stems: ReadonlySet<string>;
  readonly directories: ReadonlySet<string>;
}

function candidateHints(targets: readonly string[]): CandidateHints {
  const stems = new Set<string>();
  const directories = new Set<string>();
  for (const target of targets) {
    const stem = basename(target, extname(target)).toLowerCase();
    if (stem.length > 0) stems.add(stem);
    const directory = basename(dirname(target)).toLowerCase();
    if (directory.length > 0) directories.add(directory);
  }
  return { stems, directories };
}
function isImportCandidate(specifier: string, hints: CandidateHints): boolean {
  // Relative specifiers name the target path directly; anything else may be
  // an alias or a package map the resolver still has to confirm.
  if (!specifier.startsWith("./") && !specifier.startsWith("../")) return true;
  // Case-mismatched specifiers still resolve on case-insensitive filesystems,
  // so hints are compared folded. Both hint sets are folded once, in
  // `candidateHints`, and this check needs no filesystem call.
  const lowered = specifier.toLowerCase();
  for (const stem of hints.stems) {
    if (lowered.includes(stem)) return true;
  }
  // A directory import is the one relative form whose last segment need not
  // mention the target: the specifier names the directory whose `index.*` is
  // the target. Only `.`, `..`, a trailing slash, or a last segment equal to a
  // target's parent-directory name can be one — any other extensionless
  // specifier (`./permissions`) names a file the stem hint already ruled out,
  // so it is dropped instead of being resolved.
  if (specifier.endsWith("/")) return true;
  const trimmed = specifier.replace(/\/+$/u, "");
  const last = trimmed.slice(trimmed.lastIndexOf("/") + 1).toLowerCase();
  return (
    last === "" || last === "." || last === ".." || hints.directories.has(last)
  );
}

/** Resolution memo keyed by importer kind, importer directory, and specifier. */
class ResolutionCache {
  private readonly cache = new Map<string, string | null>();

  resolve(
    resolver: ReturnType<typeof getRuntimeModuleResolver>,
    absoluteImporter: string,
    specifier: string,
  ): string | null {
    // `extensionAlias` is chosen from the importer's own extension
    // (`src/resolver.ts`), so a `.ts` and a `.js` importer in one directory
    // resolving the same specifier can land on different files.
    const key = `${importerKind(absoluteImporter)}\u0000${dirname(absoluteImporter)}\u0000${specifier}`;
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

/** Escape a `LIKE` operand so `%`, `_`, and `\` match themselves. */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (match) => `\\${match}`);
}

function chunked<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}
