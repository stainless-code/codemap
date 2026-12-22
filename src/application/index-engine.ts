import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync, statSync, writeFileSync } from "node:fs";
import type { Stats } from "node:fs";
import { extname, isAbsolute, join, normalize, sep } from "node:path";

import { DEFAULT_INCLUDE_PATTERNS } from "../config";
import type { ResolvedCodemapConfig } from "../config";
import { LANG_MAP } from "../constants";
import {
  openReadonlyDb,
  closeDb,
  createSchema,
  createTables,
  createIndexes,
  dropAll,
  adoptLegacyIngestedChurn,
  getMeta,
  setMeta,
  deleteFileData,
  deleteSourceFtsBatch,
  insertFile,
  insertParseErrors,
  countParseErrorFiles,
  insertSymbols,
  maxSymbolId,
  insertImports,
  insertImportsWithSpecifiers,
  insertScopes,
  insertReferences,
  insertFileMetrics,
  insertFunctionParams,
  insertRuntimeMarkers,
  insertTestSuites,
  insertExports,
  insertComponents,
  insertDependencies,
  insertMarkers,
  insertSourceFts,
  insertSuppressions,
  insertCssVariables,
  insertCssClasses,
  insertCssKeyframes,
  insertTypeMembers,
  insertTypeHeritage,
  deleteHeuristicCalls,
  insertCalls,
  insertDynamicImports,
  insertAsyncCalls,
  insertEventedCalls,
  insertTryCatchRows,
  getAllFileHashes,
  META_CLONES_ENABLED_KEY,
  META_FTS5_ENABLED_KEY,
  stampSchemaVersion,
} from "../db";
import type {
  CodemapDatabase,
  DependencyRow,
  DynamicImportRow,
  ImportKind,
  ImportRow,
} from "../db";
import { filterRowsByChangedFiles } from "../git-changed";
import { globSync } from "../glob-sync";
import { hashContent } from "../hash";
import type { ParsedFile } from "../parse-worker";
import { getRuntimeModuleResolver, isStylesheet } from "../resolver";
import type { ModuleResolver } from "../resolver";
import {
  getCodemapConfig,
  getHeuristicCallsEnabled,
  getProjectRoot,
  isEphemeralMode,
  isPathExcluded,
} from "../runtime";
import { parseFilesParallel } from "../worker-pool";
import { insertDecorators, insertJsdocTags } from "./behavioral-persist";
import {
  createBindingResolveScope,
  persistBindings,
  persistReExportChains,
  rebuildBindings,
  resolveBindings,
} from "./bindings-engine";
import { resolveCalls } from "./call-resolver";
import { synthesizeCallbackCalls } from "./callback-synthesis";
import {
  cacheCloneTokenStream,
  persistCloneDetection,
} from "./clone-detection";
import { persistModuleCycles } from "./cycles-engine";
import { hydrateEditRows } from "./edit-rows";
import { appendIndexError } from "./error-log";
import { persistFileBarrelFlags } from "./file-graph-flags";
import {
  persistTypeHeritageResolution,
  resolveTypeHeritage,
  expandHeritageResolveScope,
} from "./heritage-resolver";
import { persistJsxElementsAndAttributes } from "./jsx-persist";
import type { QueryBindValue } from "./query-engine";
import { assertSingleQueryStatement, enrichQueryError } from "./query-errors";
import { assertAdHocSqlAllowed } from "./recipes-loader";
import type {
  IndexPerformanceReport,
  IndexRunStats,
  IndexTableStats,
} from "./types";

export interface IndexContext {
  readonly config: ResolvedCodemapConfig;
  readonly resolver: ModuleResolver;
  /** Skip Git file discovery for an extracted archive inside another checkout. */
  readonly fromArchive?: boolean;
}

export function runtimeIndexContext(): IndexContext {
  return { config: getCodemapConfig(), resolver: getRuntimeModuleResolver() };
}

export const VALID_EXTENSIONS = new Set(Object.keys(LANG_MAP));

/** Normalize a targeted path to the stored POSIX project-relative form, or null when it escapes. */
export function normalizeProjectPath(path: string): string | null {
  if (isAbsolute(path)) return null;
  const normalized = normalize(path).split(sep).join("/");
  if (
    normalized === "" ||
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../")
  ) {
    return null;
  }
  return normalized;
}

function indexablePathStat(
  root: string,
  relPath: string,
  safeDirs: Set<string>,
): Stats | null {
  if (relPath === "" || isAbsolute(relPath) || relPath.startsWith("/")) {
    return null;
  }
  const parts = relPath.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) {
    return null;
  }
  let current = "";
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    const rel = current === "" ? part : `${current}/${part}`;
    const last = i === parts.length - 1;
    if (!last && safeDirs.has(rel)) {
      current = rel;
      continue;
    }
    let stat: Stats;
    try {
      stat = lstatSync(join(root, rel)) as Stats;
    } catch {
      return null;
    }
    if (stat.isSymbolicLink()) return null;
    if (!last) {
      if (!stat.isDirectory()) return null;
      safeDirs.add(rel);
    } else {
      return stat;
    }
    current = rel;
  }
  return null;
}

/**
 * Whether a normalized project-relative path can be read as index input: no
 * component is a symbolic link, matching full-index discovery. `safeDirs`
 * remembers link-free directories for the length of one run.
 */
export function isIndexableProjectPath(
  root: string,
  relPath: string,
  safeDirs: Set<string> = new Set(),
): boolean {
  return indexablePathStat(root, relPath, safeDirs) !== null;
}

/**
 * `imports` rows for a CSS {@link ParsedFile}.
 *
 * @remarks
 * Prefers `cssImports`, whose rows carry their real 1-based line. Parsers and
 * adapters written against the older `cssImportSources: string[]` shape carry
 * no line at all — the real line is not derivable at this point (no source
 * reaches the index engine), so those become rows at the documented default
 * line `1`, keeping `ParsedFile.cssImportSources`'s compatibility promise.
 */
export function cssImportRowsFor(
  filePath: string,
  parsed: Pick<ParsedFile, "cssImports" | "cssImportSources">,
): ImportRow[] {
  if (parsed.cssImports?.length) {
    return parsed.cssImports.map(({ source, line_number }) => ({
      file_path: filePath,
      source,
      resolved_path: null,
      specifiers: "[]",
      is_type_only: 0,
      line_number,
    }));
  }
  return (parsed.cssImportSources ?? []).map((source) => ({
    file_path: filePath,
    source,
    resolved_path: null,
    specifiers: "[]",
    is_type_only: 0,
    line_number: 1,
  }));
}

function persistTierSubstrate(
  db: CodemapDatabase,
  relPath: string,
  data: Pick<
    ParsedFile,
    | "jsxElements"
    | "jsxAttributes"
    | "eventedCalls"
    | "asyncCalls"
    | "tryCatchRows"
    | "decorators"
    | "jsdocTags"
  >,
  symbolIdFloor: number,
) {
  if (data.jsxElements?.length || data.jsxAttributes?.length) {
    persistJsxElementsAndAttributes(
      db,
      data.jsxElements ?? [],
      data.jsxAttributes ?? [],
    );
  }
  if (data.asyncCalls?.length) insertAsyncCalls(db, data.asyncCalls);
  if (data.eventedCalls?.length) insertEventedCalls(db, data.eventedCalls);
  if (data.tryCatchRows?.length) insertTryCatchRows(db, data.tryCatchRows);
  if (data.decorators?.length)
    insertDecorators(db, relPath, data.decorators, symbolIdFloor);
  if (data.jsdocTags?.length)
    insertJsdocTags(db, relPath, data.jsdocTags, symbolIdFloor);
}

/** Cap for Git plumbing output (a 100k-file tree is ~5 MB of NUL-separated paths). */
const GIT_PATH_BUFFER_BYTES = 64 * 1024 * 1024;

/**
 * Every path Git considers part of the project: tracked plus untracked files,
 * minus everything `.gitignore` excludes. `undefined` when `root` is not a Git
 * work tree, so callers can fall back to globbing.
 */
function listGitFiles(root: string): Set<string> | undefined {
  const result = spawnSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
    {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, LC_ALL: "C" },
      maxBuffer: GIT_PATH_BUFFER_BYTES,
    },
  );
  if (result.status === 0)
    return new Set(result.stdout.split("\0").filter(Boolean));
  if (
    (result.error &&
      "code" in result.error &&
      result.error.code === "ENOENT") ||
    result.stderr?.includes("not a git repository") ||
    result.stderr?.includes("this operation must be run in a work tree")
  ) {
    return undefined;
  }
  throw (
    result.error ?? new Error(`git ls-files failed: ${result.stderr.trim()}`)
  );
}

/** Subset of `paths` that `.gitignore` excludes, in one `git check-ignore` call. */
function getGitIgnoredPaths(root: string, paths: Set<string>): Set<string> {
  if (paths.size === 0) return new Set();
  const result = spawnSync("git", ["check-ignore", "--stdin", "-z"], {
    cwd: root,
    encoding: "utf8",
    input: [...paths].join("\0") + "\0",
    maxBuffer: GIT_PATH_BUFFER_BYTES,
  });
  if (result.status === 1) return new Set();
  if (result.status === 0)
    return new Set(result.stdout.split("\0").filter(Boolean));
  throw (
    result.error ??
    new Error(`git check-ignore failed: ${result.stderr.trim()}`)
  );
}

/**
 * tinyglobby skips the links it meets, but starts in the folder that all
 * include patterns share, even when that folder is reached through a link.
 */
function sharedFolderIsLinked(root: string, files: readonly string[]): boolean {
  const first = files[0];
  if (first === undefined) return false;
  let folder = "";
  for (const part of first.split("/").slice(0, -1)) {
    folder += `${part}/`;
    if (!files.every((file) => file.startsWith(folder))) return false;
    const stat = lstatSync(join(root, folder.slice(0, -1)), {
      throwIfNoEntry: false,
    });
    if (stat?.isSymbolicLink()) return true;
  }
  return false;
}

/** A Git archive has no working tree of its own, even inside another checkout. */
export function collectFiles({
  config,
  fromArchive,
}: Pick<IndexContext, "config" | "fromArchive">): string[] {
  const { root, include, excludeDirNames } = config;
  const gitFiles = fromArchive ? undefined : listGitFiles(root);
  // Route excludeDirNames into the glob layer as `**/<name>/**` ignores —
  // tinyglobby prunes those subtrees up-front instead of walking + post-
  // filtering. isPathExcluded stays as defense-in-depth for paths that
  // somehow slip through (e.g. a future glob backend that ignores `ignore`).
  const ignore: string[] = [];
  for (const name of excludeDirNames) ignore.push(`**/${name}/**`);
  const matches = globSync([...include], root, { ignore });
  if (sharedFolderIsLinked(root, matches)) return [];
  const files: string[] = [];
  for (const path of matches) {
    if (isPathExcluded(path, excludeDirNames)) continue;
    if (gitFiles !== undefined && !gitFiles.has(path)) continue;
    files.push(path);
  }
  return [...new Set(files)].sort();
}

/** Reused between {@link getChangedFiles} and {@link indexFiles} so the incremental path reads + hashes each file once, not twice. */
export type ChangedSourceCache = Map<string, { source: string; hash: string }>;

function persistDynamicImports(
  db: CodemapDatabase,
  absPath: string,
  rows: DynamicImportRow[] | undefined,
  resolver: ModuleResolver,
): DynamicImportRow[] {
  if (!rows?.length) return [];
  for (const row of rows) {
    if (row.source_kind === "literal" && row.source_text) {
      row.resolved_path = resolver.resolveModuleSpecifier(
        absPath,
        row.source_text,
      );
    }
  }
  insertDynamicImports(db, rows);
  return rows;
}

// Incremental indexing: `last_indexed_commit` must still be an ancestor of HEAD (otherwise
// history was rewritten — caller does a full rebuild). Union `git diff` (committed deltas
// since that commit) with `git status --porcelain` (staged + unstaged not in the diff alone).
// Filter to extensions we index and check for indexed paths that disappeared.
export function getChangedFiles(
  db: CodemapDatabase,
  config?: ResolvedCodemapConfig,
): {
  changed: string[];
  deleted: string[];
  existingPaths: Set<string>;
  /** Source + hash for every entry in `changed[]`; reused by indexFiles to skip the second read+hash pass. */
  sourceCache: ChangedSourceCache;
  /** Existing `files.content_hash` map (all indexed paths) — reused by indexFiles to skip its own getAllFileHashes call. */
  existingHashes: Map<string, string>;
  unreadable?: UnreadableFile[];
} | null {
  const lastCommit = getMeta(db, "last_indexed_commit");
  if (lastCommit === undefined) return null;

  try {
    const resolved = config ?? getCodemapConfig();
    const { root, excludeDirNames } = resolved;
    const diffDeletedFromCommit: string[] = [];
    let diffFiles: string[] = [];
    let snapshotPaths: Set<string> | undefined;
    if (lastCommit === "") {
      if (getCurrentCommit(root) !== "") return null;
      snapshotPaths = new Set(collectFiles({ config: resolved }));
    } else {
      const isAncestor = spawnSync(
        "git",
        ["merge-base", "--is-ancestor", lastCommit, "HEAD"],
        {
          cwd: root,
        },
      );
      if (isAncestor.status !== 0) return null;

      const diffResult = spawnSync(
        "git",
        ["diff", "--name-status", "-z", "--no-renames", `${lastCommit}..HEAD`],
        {
          cwd: root,
        },
      );
      const statusResult = spawnSync(
        "git",
        [
          "status",
          "--porcelain",
          "-z",
          "--no-renames",
          "--untracked-files=all",
        ],
        {
          cwd: root,
          maxBuffer: GIT_PATH_BUFFER_BYTES,
        },
      );
      if (diffResult.status !== 0 || statusResult.status !== 0) return null;

      // --name-status -z records are STATUS NUL path NUL pairs (paths unquoted).
      const diffRecords = diffResult.stdout
        .toString()
        .split("\0")
        .filter(Boolean);
      for (let i = 0; i < diffRecords.length; i += 2) {
        const status = diffRecords[i];
        const path = diffRecords[i + 1];
        if (path === undefined) continue;
        if (status === "D") diffDeletedFromCommit.push(path);
        else diffFiles.push(path);
      }
      // Porcelain -z records are NUL-terminated; paths are unquoted (no C-style quoting).
      const statusFiles = statusResult.stdout
        .toString()
        .split("\0")
        .filter(Boolean)
        .map((line: string) => line.slice(3));
      diffFiles = diffFiles.concat(statusFiles);
    }
    const indexedFiles = db
      .query<{
        path: string;
        content_hash: string;
        last_modified: number;
      }>("SELECT path, content_hash, last_modified FROM files")
      .all();
    const existingHashes = new Map(
      indexedFiles.map((file) => [file.path, file.content_hash]),
    );
    const defaultIncludes =
      resolved.include.length === DEFAULT_INCLUDE_PATTERNS.length &&
      DEFAULT_INCLUDE_PATTERNS.every(
        (pattern, i) => resolved.include[i] === pattern,
      );
    const candidates =
      snapshotPaths ??
      new Set(
        diffFiles.filter((path) => {
          if (isPathExcluded(path, excludeDirNames)) return false;
          return (
            existingHashes.has(path) ||
            (defaultIncludes && extname(path).toLowerCase() in LANG_MAP)
          );
        }),
      );

    const globSafeCandidates = new Set<string>();
    if (snapshotPaths === undefined) {
      // Discover paths selected by the include globs, including custom extensions.
      // This also finds tracked files restored after their indexed deletion.
      for (const path of collectFiles({ config: resolved })) {
        if (!existingHashes.has(path)) {
          candidates.add(path);
          globSafeCandidates.add(path);
        }
      }
    }
    const safeDirs = new Set<string>();
    const statCache = new Map<string, Stats | null>();
    const statSafe = (path: string): Stats | null => {
      if (!statCache.has(path)) {
        statCache.set(path, indexablePathStat(root, path, safeDirs));
      }
      return statCache.get(path) ?? null;
    };
    let ignored: Set<string>;
    if (snapshotPaths !== undefined) {
      ignored = new Set();
    } else {
      const ignoreInput = new Set<string>();
      for (const path of existingHashes.keys()) {
        if (statSafe(path) !== null) ignoreInput.add(path);
      }
      for (const path of candidates) {
        if (globSafeCandidates.has(path) || statSafe(path) !== null) {
          ignoreInput.add(path);
        }
      }
      ignored = getGitIgnoredPaths(root, ignoreInput);
    }
    const changed: string[] = [];
    const unreadable: UnreadableFile[] = [];
    const deleted = new Set(diffDeletedFromCommit);
    const checkCleanPaths =
      snapshotPaths === undefined && getMeta(db, "indexed_at") !== undefined;
    for (const { path, last_modified } of indexedFiles) {
      if (
        (snapshotPaths !== undefined && !snapshotPaths.has(path)) ||
        ignored.has(path) ||
        isPathExcluded(path, excludeDirNames)
      ) {
        deleted.add(path);
        continue;
      }

      const stat = (
        snapshotPaths?.has(path) === true
          ? statSync(join(root, path), { throwIfNoEntry: false })
          : statSafe(path)
      ) as Stats | null | undefined;
      if (!stat || !stat.isFile()) {
        deleted.add(path);
        continue;
      }

      deleted.delete(path);
      // Git status drops a restored file even if the index captured its dirty contents.
      if (checkCleanPaths && Math.floor(stat.mtimeMs) !== last_modified)
        candidates.add(path);
    }
    const sourceCache: ChangedSourceCache = new Map();

    for (const f of candidates) {
      if (ignored.has(f)) continue;
      if (
        snapshotPaths === undefined &&
        !globSafeCandidates.has(f) &&
        statSafe(f) === null
      ) {
        deleted.add(f);
        continue;
      }
      const absPath = join(root, f);
      let source: string;
      try {
        source = readFileSync(absPath, "utf-8");
      } catch (err) {
        deleted.add(f);
        const reason = err instanceof Error ? err.message : String(err);
        if (isUnreadableReason(reason)) {
          unreadable.push({ file_path: f, reason });
        }
        continue;
      }
      const hash = hashContent(source);
      if (existingHashes.get(f) !== hash) {
        changed.push(f);
        sourceCache.set(f, { source, hash });
      }
    }

    // Only indexed paths can be deleted. `git status` keeps listing an
    // uncommitted deletion after an earlier run removed it (#369), and commits
    // can delete paths that were never indexed.
    const deletedIndexed = [...deleted].filter((path) =>
      existingHashes.has(path),
    );
    const existingPaths = new Set(existingHashes.keys());
    for (const path of deletedIndexed) existingPaths.delete(path);

    return {
      changed,
      deleted: deletedIndexed,
      existingPaths,
      sourceCache,
      existingHashes,
      unreadable,
    };
  } catch {
    return null;
  }
}

export function getCurrentCommit(root = getProjectRoot()): string {
  const result = spawnSync("git", ["rev-parse", "HEAD"], {
    cwd: root,
  });
  return result.status === 0 ? result.stdout.toString().trim() : "";
}

function reportParseError(
  stateDir: string,
  relPath: string,
  reason: string,
): void {
  console.error(`  Parse error in ${relPath}: ${reason}`);
  try {
    appendIndexError(stateDir, relPath, reason);
  } catch {
    // logging must not fail the index run
  }
}

function isVanishedReadError(reason: string): boolean {
  return /^(ENOENT|ENOTDIR)\b/.test(reason);
}

/** Worth one warning line: not vanished mid-run, not a directory. */
function isUnreadableReason(reason: string): boolean {
  return !isVanishedReadError(reason) && !/^EISDIR\b/.test(reason);
}

/** "EACCES: permission denied, open '/abs/path'" -> "permission denied". */
function shortReadReason(reason: string): string {
  const noPath = reason.split(", open '")[0] ?? reason;
  return noPath.replace(/^[A-Z]+:\s*/, "");
}

export interface UnreadableFile {
  file_path: string;
  reason: string;
}

/** One warning line for every file the run could not read. */
export function warnUnreadableFiles(failures: readonly UnreadableFile[]): void {
  if (failures.length === 0) return;
  const paths = failures.slice(0, 5).map((f) => f.file_path);
  console.error(
    `Warning: ${failures.length} file(s) could not be read (${shortReadReason(failures[0].reason)}): ${paths.join(", ")}${failures.length > paths.length ? ", ..." : ""}`,
  );
}

function countParseFailures(results: readonly ParsedFile[]): number {
  let failures = 0;
  for (const parsed of results) {
    if (parsed.readError !== undefined) continue;
    if (parsed.error || parsed.parseError || parsed.parseErrors?.length)
      failures++;
  }
  return failures;
}

function refreshUnchangedModuleEdges(
  db: CodemapDatabase,
  parsedPaths: Set<string>,
  removedPaths: string[],
  addedPaths: Set<string>,
  indexedPaths: Set<string>,
  { config: { root }, resolver }: IndexContext,
): string[] {
  const changed = new Set<string>();
  for (const path of removedPaths) {
    for (const sql of [
      "UPDATE imports SET resolved_path = NULL WHERE resolved_path = ? RETURNING file_path",
      "UPDATE dynamic_imports SET resolved_path = NULL WHERE resolved_path = ? RETURNING file_path",
      "DELETE FROM dependencies WHERE to_path = ? RETURNING from_path AS file_path",
    ]) {
      for (const row of db.query<{ file_path: string }>(sql).all(path)) {
        changed.add(row.file_path);
      }
    }
  }

  const resolveLocal = resolver.createLocalModuleResolver();
  for (const { candidates, update, resolve } of [
    {
      candidates: `SELECT id, file_path, source, resolved_path, kind FROM imports
                   WHERE resolved_path IS NULL OR ? OR lower(file_path) LIKE '%.css'`,
      update: "UPDATE imports SET resolved_path = ? WHERE id = ?",
      resolve: resolveLocal,
    },
    {
      candidates: `SELECT id, file_path, source_text AS source, resolved_path, 'import' AS kind FROM dynamic_imports
                   WHERE source_kind = 'literal' AND source_text <> '' AND (resolved_path IS NULL OR ?)`,
      update: "UPDATE dynamic_imports SET resolved_path = ? WHERE id = ?",
      resolve: resolver.resolveModuleSpecifier,
    },
  ]) {
    const rows = db
      .query<{
        id: number;
        file_path: string;
        source: string;
        resolved_path: string | null;
        kind: ImportKind;
      }>(candidates)
      .all(Number(addedPaths.size > 0));
    for (const row of rows) {
      if (parsedPaths.has(row.file_path)) continue;
      const target = resolve(join(root, row.file_path), row.source, row.kind);
      if (isStylesheet(row.file_path)) {
        const isNewEdge = target !== null && addedPaths.has(target);
        if (target === row.resolved_path && !isNewEdge) continue;
      } else if (
        !target ||
        !(row.resolved_path === null ? indexedPaths : addedPaths).has(target)
      ) {
        continue;
      }
      if (target !== row.resolved_path) db.run(update, [target, row.id]);
      changed.add(row.file_path);
    }
  }

  for (const row of db
    .query<{
      file_path: string;
      re_export_source: string;
      re_export_resolved_path: string | null;
    }>(
      `SELECT DISTINCT file_path, re_export_source, re_export_resolved_path FROM exports
       WHERE is_re_export = 1 AND re_export_source <> ''`,
    )
    .all()) {
    if (parsedPaths.has(row.file_path)) continue;
    const target = resolveIndexedReExport(
      join(root, row.file_path),
      row.re_export_source,
      indexedPaths,
      resolver,
    );
    if (target === row.re_export_resolved_path) continue;
    db.run(
      "UPDATE exports SET re_export_resolved_path = ? WHERE file_path = ? AND re_export_source = ? AND is_re_export = 1",
      [target, row.file_path, row.re_export_source],
    );
    changed.add(row.file_path);
  }

  for (const file of changed) {
    db.run("DELETE FROM dependencies WHERE from_path = ?", [file]);
    db.run(
      `INSERT INTO dependencies (from_path, to_path)
       SELECT DISTINCT imports.file_path, imports.resolved_path
       FROM imports JOIN files ON files.path = imports.resolved_path
       WHERE imports.file_path = ?`,
      [file],
    );
    db.run(
      `INSERT OR IGNORE INTO dependencies (from_path, to_path)
       SELECT DISTINCT file_path, re_export_resolved_path FROM exports
       WHERE file_path = ? AND is_re_export = 1 AND re_export_resolved_path <> file_path`,
      [file],
    );
    db.run(
      `INSERT OR IGNORE INTO dependencies (from_path, to_path, kind)
       SELECT DISTINCT dynamic_imports.file_path, dynamic_imports.resolved_path, 'dynamic'
       FROM dynamic_imports JOIN files ON files.path = dynamic_imports.resolved_path
       WHERE dynamic_imports.file_path = ? AND source_kind = 'literal'
         AND dynamic_imports.file_path <> dynamic_imports.resolved_path`,
      [file],
    );
  }
  return [...changed];
}

/** Re-export graph targets must be indexed project files. */
function resolveIndexedReExport(
  absoluteFilePath: string,
  source: string,
  indexedPaths: Set<string>,
  resolver: ModuleResolver,
): string | null {
  const target = resolver.resolveModuleSpecifier(absoluteFilePath, source);
  return target && indexedPaths.has(target) ? target : null;
}

function insertParsedResults(
  db: CodemapDatabase,
  results: ParsedFile[],
  indexedPaths: Set<string>,
  { config: { root, stateDir, clones }, resolver }: IndexContext,
) {
  let indexed = 0;
  const unreadable: UnreadableFile[] = [];

  const transaction = db.transaction(() => {
    for (const parsed of results) {
      if (parsed.error) {
        // The file stays out of the index (its old rows were deleted by
        // the caller) and is retried next run; say so once per run below.
        // Vanished mid-run files and directories are not reported.
        const reason = parsed.readError;
        if (reason !== undefined && isUnreadableReason(reason)) {
          unreadable.push({ file_path: parsed.relPath, reason });
        }
        continue;
      }

      if (parsed.parseError) {
        reportParseError(
          stateDir,
          parsed.relPath,
          "parser threw: " + parsed.parseError,
        );
      }

      if (parsed.hasSideEffects) {
        parsed.fileRow.has_side_effects = parsed.hasSideEffects;
      }

      insertFile(db, parsed.fileRow);
      const diagnostics = parsed.parseErrors ?? [];
      if (diagnostics.length > 0) {
        reportParseError(
          stateDir,
          parsed.relPath,
          "syntax error: " + diagnostics[0].message,
        );
        insertParseErrors(db, diagnostics);
      }
      if (parsed.parseError) {
        insertParseErrors(db, [
          {
            file_path: parsed.relPath,
            line: 0,
            column: 0,
            message: "parser threw: " + parsed.parseError,
          },
        ]);
      }

      if (parsed.content !== undefined) {
        // Plain insert: this path has no row yet. A full rebuild starts empty,
        // and an incremental run called `deleteFileData` first. A delete here
        // would read the text of every file inserted so far.
        insertSourceFts(db, parsed.fileRow.path, parsed.content);
      }

      // Opt-in clone detection: the worker only emits a stream when
      // `clones.enabled`, so this write is unreachable on a default run.
      if (clones.enabled && parsed.cloneTokens !== undefined) {
        cacheCloneTokenStream(
          db,
          parsed.fileRow.content_hash,
          clones.mode,
          parsed.cloneTokens,
        );
      }

      try {
        if (parsed.category === "text") {
          if (parsed.markers?.length) insertMarkers(db, parsed.markers);
        } else if (parsed.category === "css") {
          if (parsed.cssVariables?.length) {
            insertCssVariables(db, parsed.cssVariables);
          }
          if (parsed.cssClasses?.length) {
            insertCssClasses(db, parsed.cssClasses);
          }
          if (parsed.cssKeyframes?.length) {
            insertCssKeyframes(db, parsed.cssKeyframes);
          }
          if (parsed.markers?.length) insertMarkers(db, parsed.markers);

          {
            const cssImportRows = cssImportRowsFor(parsed.relPath, parsed);
            const deps = resolver.resolveImports(
              join(root, parsed.relPath),
              cssImportRows,
              indexedPaths,
            );
            if (cssImportRows.length) insertImports(db, cssImportRows);
            if (deps.length) insertDependencies(db, deps);
          }
        } else {
          const absPath = join(root, parsed.relPath);
          const symbolIdFloor = maxSymbolId(db);
          if (parsed.symbols?.length) insertSymbols(db, parsed.symbols);

          const deps: DependencyRow[] = [];
          if (parsed.imports?.length || parsed.importSpecifiers?.length) {
            if (parsed.imports?.length) {
              deps.push(
                ...resolver.resolveImports(
                  absPath,
                  parsed.imports,
                  indexedPaths,
                ),
              );
            }
            insertImportsWithSpecifiers(
              db,
              parsed.imports ?? [],
              parsed.importSpecifiers ?? [],
            );
          }
          if (parsed.scopes?.length) insertScopes(db, parsed.scopes);
          if (parsed.references?.length)
            insertReferences(db, parsed.references);
          if (parsed.fileMetrics) insertFileMetrics(db, [parsed.fileMetrics]);
          if (parsed.functionParams?.length)
            insertFunctionParams(db, parsed.functionParams);
          if (parsed.runtimeMarkers?.length)
            insertRuntimeMarkers(db, parsed.runtimeMarkers);
          if (parsed.testSuites?.length)
            insertTestSuites(db, parsed.testSuites);

          if (parsed.exports?.length) {
            const targets = new Map<string, string | null>();
            for (const row of parsed.exports) {
              const source = row.re_export_source;
              if (row.is_re_export !== 1 || !source) continue;
              if (!targets.has(source)) {
                targets.set(
                  source,
                  resolveIndexedReExport(
                    absPath,
                    source,
                    indexedPaths,
                    resolver,
                  ),
                );
              }
              row.re_export_resolved_path = targets.get(source) ?? null;
            }
            for (const target of targets.values()) {
              if (target && target !== parsed.relPath) {
                deps.push({ from_path: parsed.relPath, to_path: target });
              }
            }
            insertExports(db, parsed.exports);
          }
          if (deps.length) insertDependencies(db, deps);
          if (parsed.components?.length) {
            insertComponents(db, parsed.components);
          }
          if (parsed.markers?.length) insertMarkers(db, parsed.markers);
          if (parsed.typeMembers?.length) {
            insertTypeMembers(db, parsed.typeMembers);
          }
          if (parsed.typeHeritage?.length) {
            insertTypeHeritage(db, parsed.typeHeritage);
          }
          if (parsed.calls?.length) insertCalls(db, parsed.calls);
          const dynamicRows = persistDynamicImports(
            db,
            absPath,
            parsed.dynamicImports,
            resolver,
          );
          const dynamicDeps: DependencyRow[] = [];
          for (const row of dynamicRows) {
            if (row.source_kind !== "literal" || !row.resolved_path) continue;
            if (row.resolved_path === parsed.relPath) continue;
            if (!indexedPaths.has(row.resolved_path)) continue;
            dynamicDeps.push({
              from_path: parsed.relPath,
              to_path: row.resolved_path,
              kind: "dynamic",
            });
          }
          if (dynamicDeps.length) insertDependencies(db, dynamicDeps);
          persistTierSubstrate(db, parsed.relPath, parsed, symbolIdFloor);
        }
        if (parsed.suppressions?.length)
          insertSuppressions(db, parsed.suppressions);
      } catch (err) {
        reportParseError(
          stateDir,
          parsed.relPath,
          err instanceof Error ? err.message : String(err),
        );
      }

      indexed++;
    }
  });

  transaction();
  warnUnreadableFiles(unreadable);
  return indexed;
}

export function fetchTableStats(db: CodemapDatabase): IndexTableStats {
  const row = db
    .query<Record<string, number>>(
      `SELECT
        (SELECT COUNT(*) FROM files) as files,
        (SELECT COUNT(*) FROM symbols) as symbols,
        (SELECT COUNT(*) FROM imports) as imports,
        (SELECT COUNT(*) FROM exports) as exports,
        (SELECT COUNT(*) FROM components) as components,
        (SELECT COUNT(*) FROM dependencies) as dependencies,
        (SELECT COUNT(*) FROM markers) as markers,
        (SELECT COUNT(*) FROM type_members) as type_members,
        (SELECT COUNT(*) FROM type_heritage) as type_heritage,
        (SELECT COUNT(*) FROM calls) as calls,
        (SELECT COUNT(*) FROM css_variables) as css_vars,
        (SELECT COUNT(*) FROM css_classes) as css_classes,
        (SELECT COUNT(*) FROM css_keyframes) as css_keyframes,
        (SELECT COUNT(*) FROM scopes) as scopes,
        (SELECT COUNT(*) FROM "references") as "references",
        (SELECT COUNT(*) FROM bindings) as bindings,
        (SELECT COUNT(*) FROM import_specifiers) as import_specifiers,
        (SELECT COUNT(*) FROM function_params) as function_params,
        (SELECT COUNT(*) FROM runtime_markers) as runtime_markers,
        (SELECT COUNT(*) FROM test_suites) as test_suites,
        (SELECT COUNT(*) FROM re_export_chains) as re_export_chains,
        (SELECT COUNT(*) FROM module_cycles) as module_cycles,
        (SELECT COUNT(*) FROM dynamic_imports) as dynamic_imports,
        (SELECT COUNT(*) FROM file_metrics) as file_metrics,
        (SELECT COUNT(*) FROM file_churn) as file_churn`,
    )
    .get()!;
  return row as IndexTableStats;
}

export async function indexFiles(
  db: CodemapDatabase,
  filePaths: string[],
  fullRebuild: boolean,
  knownIndexedPaths?: Set<string>,
  options?: {
    quiet?: boolean;
    performance?: boolean;
    collectMs?: number;
    /** Skip `git rev-parse HEAD` and stamp this sha. See `RunIndexOptions.commit`. */
    commit?: string;
    /** When set, incremental branch skips the second readFileSync + hashContent per entry. Absent / sparse → inline read+hash. */
    sourceCache?: ChangedSourceCache;
    /** When set, incremental branch skips its own `getAllFileHashes(db)` call. */
    existingHashes?: Map<string, string>;
    /** When set, incremental branch deletes these paths inside the same transaction as re-indexing. */
    deletedPaths?: string[];
    /** `--discard-legacy-churn`: drop pre-#380 churn rows the refresh cannot rewrite. */
    discardLegacyChurn?: boolean;
  },
  context = runtimeIndexContext(),
): Promise<IndexRunStats> {
  const { config, resolver } = context;
  const { root, fts5 } = config;
  const quiet = options?.quiet ?? false;
  const wantPerformance = options?.performance === true;
  const startTime = performance.now();
  let parseMs = 0;
  let insertMs = 0;
  let indexCreateMs = 0;
  let bindingsMs = 0;
  let heritageMs = 0;
  let clonesMs = 0;
  let moduleCyclesMs = 0;
  let reExportChainsMs = 0;
  let slowest: { path: string; parse_ms: number }[] = [];

  if (fullRebuild) {
    // Resolver inputs (the tsconfig chain, every in-root and ancestor
    // package.json) are part of the extraction fingerprint, so a forced
    // rebuild must resolve imports from the contents the new fingerprint
    // describes. Refreshing re-creates the resolver factories, which re-reads
    // those files.
    resolver.refreshModuleResolution();
    adoptLegacyIngestedChurn(db, {
      discardLegacyChurn: options?.discardLegacyChurn === true,
    });
    dropAll(db);
    createTables(db);
    db.run("PRAGMA synchronous = OFF");
    db.run("PRAGMA foreign_keys = OFF");
    // WAL is pure overhead during full rebuild — recovery is "rerun --full"
    // (rebuild starts with another dropAll). Restored post-bindings phase.
    db.run("PRAGMA journal_mode = OFF");
    // dropAll wiped meta; re-seed `fts5_enabled` + `schema_version` so the
    // next run's toggle-change detection has a reference point.
    setMeta(db, META_FTS5_ENABLED_KEY, fts5 ? "1" : "0");
    setMeta(db, META_CLONES_ENABLED_KEY, config.clones.enabled ? "1" : "0");
    stampSchemaVersion(db);
  } else {
    createSchema(db);
  }
  const fts5WasEmpty = fullRebuild && fts5 && !quiet && countFts5Rows(db) === 0;

  const safeFilePaths = fullRebuild ? filePaths : [];
  const rejectedFilePaths: string[] = fullRebuild ? [] : [];
  if (!fullRebuild) {
    const safeDirs = new Set<string>();
    for (const path of filePaths) {
      if (isIndexableProjectPath(root, path, safeDirs))
        safeFilePaths.push(path);
      else rejectedFilePaths.push(path);
    }
  }
  const indexedPaths = knownIndexedPaths ?? new Set(safeFilePaths);

  let indexed = 0;
  let skipped = 0;
  let parseFailures = 0;
  let heritageScopePaths: string[] | undefined;
  let bindingScopePaths: string[] | undefined;

  if (fullRebuild) {
    const parseStart = performance.now();
    const results = await parseFilesParallel(safeFilePaths, config);
    parseMs = performance.now() - parseStart;
    parseFailures = countParseFailures(results);
    // relPath is always POSIX-normalized ASCII (toRelativePosix upstream); byte order suffices
    // for architecture.md § Sorted inserts' B-tree locality and skips the Intl-collator tax.
    results.sort((a, b) =>
      a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0,
    );
    if (wantPerformance) {
      slowest = results
        .filter((r) => typeof r.parseMs === "number")
        .map((r) => ({ path: r.relPath, parse_ms: Math.round(r.parseMs!) }))
        .sort((a, b) => b.parse_ms - a.parse_ms)
        .slice(0, 10);
    }
    for (const parsed of results) {
      if (parsed.error) indexedPaths.delete(parsed.relPath);
    }
    const insertStart = performance.now();
    indexed = insertParsedResults(db, results, indexedPaths, context);
    insertMs = performance.now() - insertStart;
    heritageScopePaths = undefined;
  } else {
    const existingHashes = options?.existingHashes ?? getAllFileHashes(db);
    const sourceCache = options?.sourceCache;
    const toParse: string[] = [];
    const readFailed: string[] = [];
    const unreadable: UnreadableFile[] = [];

    const rejectedIndexedPaths = rejectedFilePaths.filter((path) =>
      existingHashes.has(path),
    );

    for (const relPath of safeFilePaths) {
      const absPath = join(root, relPath);
      let hash: string;
      const cached = sourceCache?.get(relPath);
      if (cached !== undefined) {
        hash = cached.hash;
      } else {
        try {
          hash = hashContent(readFileSync(absPath, "utf-8"));
        } catch (err) {
          readFailed.push(relPath);
          const reason = err instanceof Error ? err.message : String(err);
          if (isUnreadableReason(reason)) {
            unreadable.push({ file_path: relPath, reason });
          }
          continue;
        }
      }

      if (existingHashes.get(relPath) === hash) {
        skipped++;
      } else {
        toParse.push(relPath);
      }
    }

    warnUnreadableFiles(unreadable);

    const parseStart = performance.now();
    const parsedResults = await parseFilesParallel(toParse, config);
    parseMs = performance.now() - parseStart;
    parseFailures = countParseFailures(parsedResults);

    const parsedPaths = new Set(
      parsedResults
        .filter((parsed) => !parsed.error)
        .map((parsed) => parsed.relPath),
    );
    const removedPaths = [
      ...new Set([
        ...readFailed,
        ...(options?.deletedPaths ?? []),
        ...rejectedIndexedPaths,
        ...parsedResults
          .filter((parsed) => parsed.error)
          .map((parsed) => parsed.relPath),
      ]),
    ].filter((path) => existingHashes.has(path) && !parsedPaths.has(path));
    const addedPaths = new Set(
      [...parsedPaths].filter((path) => !existingHashes.has(path)),
    );
    const fileSetChanged = removedPaths.length > 0 || addedPaths.size > 0;
    if (fileSetChanged) {
      resolver.refreshModuleResolution();
      for (const path of removedPaths) indexedPaths.delete(path);
    }

    const changedBindingPaths = [
      ...toParse,
      ...readFailed,
      ...(options?.deletedPaths ?? []),
      ...rejectedIndexedPaths,
    ];
    const bindingScope = changedBindingPaths.length
      ? createBindingResolveScope(db)
      : undefined;
    const oldBindingPaths = bindingScope?.expand(changedBindingPaths) ?? [];
    const transaction = db.transaction(() => {
      const deleted = [
        ...new Set([...(options?.deletedPaths ?? []), ...rejectedIndexedPaths]),
      ];
      if (deleted.length > 0) {
        deleteFilesFromIndex(db, deleted, quiet);
      }
      for (const relPath of readFailed) {
        deleteFileData(db, relPath);
      }
      for (const parsed of parsedResults) {
        deleteFileData(db, parsed.relPath);
      }
      indexed += insertParsedResults(db, parsedResults, indexedPaths, context);
      return fileSetChanged
        ? refreshUnchangedModuleEdges(
            db,
            parsedPaths,
            removedPaths,
            addedPaths,
            indexedPaths,
            context,
          )
        : [];
    });

    const refreshedModulePaths = transaction();
    const changedModulePaths = [
      ...changedBindingPaths,
      ...refreshedModulePaths,
    ];
    bindingScope?.refresh(changedModulePaths);
    bindingScopePaths = [
      ...new Set([
        ...oldBindingPaths,
        ...(bindingScope?.expand(changedModulePaths) ?? []),
      ]),
    ];
    heritageScopePaths = [
      ...new Set([
        ...safeFilePaths,
        ...rejectedIndexedPaths,
        ...refreshedModulePaths,
        ...parsedResults.map((p) => p.relPath),
        ...(options?.deletedPaths ?? []),
      ]),
    ];
  }

  if (fullRebuild) {
    const idxStart = performance.now();
    createIndexes(db);
    indexCreateMs = performance.now() - idxStart;
    // PRAGMAs stay OFF through the bindings / cycles / re-exports phase
    // below — those steps insert another N rows per ref (~243k on a 2k-file
    // tree) and FK validation + fsync per row dominated bindings_ms by ~83%
    // pre-2026-05. Restored after the phase ends.
    stampSchemaVersion(db);
  }

  setMeta(db, "last_indexed_commit", options?.commit ?? getCurrentCommit(root));
  setMeta(db, "indexed_at", new Date().toISOString());
  const fileCount = db
    .query<{ c: number }>("SELECT COUNT(*) as c FROM files")
    .get()!.c;
  setMeta(db, "file_count", String(fileCount));
  setMeta(db, "project_root", root);

  persistFileBarrelFlags(db);

  // Refresh both old and new consumers after replacing the source rows.
  if (fullRebuild || (bindingScopePaths && bindingScopePaths.length > 0)) {
    const bindingsStart = performance.now();
    if (bindingScopePaths === undefined) rebuildBindings(db);
    else {
      persistBindings(
        db,
        resolveBindings(db, bindingScopePaths),
        bindingScopePaths,
      );
    }
    bindingsMs = performance.now() - bindingsStart;

    const cyclesStart = performance.now();
    persistModuleCycles(db);
    moduleCyclesMs = performance.now() - cyclesStart;

    const reExportStart = performance.now();
    persistReExportChains(db);
    reExportChainsMs = performance.now() - reExportStart;
  }

  let callResolveScope: string[] | undefined;
  if (fullRebuild) {
    const heritageStart = performance.now();
    const heritageRows = resolveTypeHeritage(db);
    persistTypeHeritageResolution(db, heritageRows);
    heritageMs = performance.now() - heritageStart;

    db.run("PRAGMA synchronous = NORMAL");
    db.run("PRAGMA foreign_keys = ON");
    db.run("PRAGMA journal_mode = WAL");
  } else if (heritageScopePaths && heritageScopePaths.length > 0) {
    const heritageStart = performance.now();
    const scope = expandHeritageResolveScope(db, heritageScopePaths);
    callResolveScope = [...new Set([...scope, ...(bindingScopePaths ?? [])])];
    const heritageRows = resolveTypeHeritage(db, scope);
    persistTypeHeritageResolution(db, heritageRows);
    heritageMs = performance.now() - heritageStart;
  }

  if (fullRebuild || (callResolveScope && callResolveScope.length > 0)) {
    const callScopePaths = callResolveScope ? callResolveScope : undefined;
    runCallResolveAndSynthesis(
      db,
      callScopePaths,
      config.synthesis.heuristicCalls,
    );
  }

  // Derived clone pass — recomputed from the token-stream cache on every run
  // while enabled (full or incremental), so recipes never read a half-updated
  // snapshot. Skipped entirely when off: no tokenisation, no rows.
  if (config.clones.enabled) {
    const clonesStart = performance.now();
    const cloneStats = persistCloneDetection(db, {
      minTokens: config.clones.minTokens,
      mode: config.clones.mode,
    });
    clonesMs = performance.now() - clonesStart;
    if (!quiet) {
      console.error(
        `[clones] ${cloneStats.groups} groups / ${cloneStats.instances} instances (mode=${config.clones.mode}, min_tokens=${config.clones.minTokens})`,
      );
    }
  }

  const elapsed = Math.round(performance.now() - startTime);
  const stats = fetchTableStats(db);
  const parseErrorFiles = countParseErrorFiles(db);
  if (parseErrorFiles > 0) {
    const paths = db
      .query<{ file_path: string }>(
        "SELECT DISTINCT file_path FROM parse_errors ORDER BY file_path LIMIT 5",
      )
      .all()
      .map((row) => row.file_path);
    console.error(
      `Warning: ${parseErrorFiles} file(s) with parse errors: ${paths.join(", ")}${parseErrorFiles > paths.length ? ", ..." : ""}`,
    );
  }

  let perf: IndexPerformanceReport | undefined;
  if (wantPerformance) {
    const collectMs = Math.round(options?.collectMs ?? 0);
    perf = {
      collect_ms: collectMs,
      parse_ms: Math.round(parseMs),
      insert_ms: Math.round(insertMs),
      index_create_ms: Math.round(indexCreateMs),
      bindings_ms: Math.round(bindingsMs),
      module_cycles_ms: Math.round(moduleCyclesMs),
      re_export_chains_ms: Math.round(reExportChainsMs),
      heritage_ms: Math.round(heritageMs),
      clones_ms: Math.round(clonesMs),
      churn_ms: 0,
      total_ms: elapsed,
      slowest_files: slowest,
    };
    // Env-var output for scripts/check-perf-baseline.ts; absent var = no-op.
    const perfJsonPath = process.env.CODEMAP_PERFORMANCE_JSON;
    if (perfJsonPath !== undefined && perfJsonPath !== "") {
      try {
        writeFileSync(perfJsonPath, JSON.stringify(perf, null, 2));
      } catch (err) {
        console.error(
          `[performance] failed to write ${perfJsonPath}: ${err instanceof Error ? err.message : err}`,
        );
      }
    }
  }

  if (fts5WasEmpty && fts5) {
    const fts5Rows = countFts5Rows(db);
    if (fts5Rows > 0) {
      console.error(
        `[fts5] source_fts populated: ${fts5Rows} files / ${formatFts5SizeDelta(db)}`,
      );
    }
  }

  if (!quiet) {
    console.log(
      `\n  Codemap ${fullRebuild ? "(full rebuild)" : "(incremental)"}`,
    );
    console.log(
      `  ${indexed} files indexed, ${skipped} unchanged${parseFailures > 0 ? `, ${parseFailures} parse failures` : ""}, ${elapsed}ms`,
    );
    console.log(`  ───────────────────────────────────`);
    for (const [key, value] of Object.entries(stats)) {
      console.log(`  ${(key + ":").padEnd(14)}${value}`);
    }
    if (perf) {
      console.log(`  ───────────────────────────────────`);
      console.log(`  Performance breakdown (ms)`);
      console.log(`    collect:        ${perf.collect_ms}  (file glob)`);
      console.log(`    parse:          ${perf.parse_ms}  (workers)`);
      console.log(`    insert:         ${perf.insert_ms}  (bulk SQL)`);
      console.log(
        `    index_create:   ${perf.index_create_ms}  (B-tree build)`,
      );
      console.log(
        `    bindings:       ${perf.bindings_ms}  (resolveBindings + persist)`,
      );
      console.log(
        `    module_cycles:  ${perf.module_cycles_ms}  (persistModuleCycles)`,
      );
      console.log(
        `    re_exports:     ${perf.re_export_chains_ms}  (persistReExportChains)`,
      );
      console.log(
        `    heritage:       ${perf.heritage_ms}  (resolveTypeHeritage + persist)`,
      );
      console.log(
        `    clones:         ${perf.clones_ms}  (persistCloneDetection)`,
      );
      console.log(
        `    index_run:      ${perf.total_ms}  (parse + insert + index_create + DDL + bindings + cycles + re_exports + heritage + clones)`,
      );
      if (perf.slowest_files.length > 0) {
        console.log(
          `  Top ${perf.slowest_files.length} slowest files (parse ms)`,
        );
        for (const f of perf.slowest_files) {
          console.log(`    ${String(f.parse_ms).padStart(5)}  ${f.path}`);
        }
      }
    }
    console.log();
  }

  return {
    indexed,
    skipped,
    elapsedMs: elapsed,
    fullRebuild,
    stats,
    performance: perf,
  };
}

/**
 * These queries bind one parameter per file, and SQLite allows 32,766. The
 * heuristic edges add the files of connected emitters, so stay well below.
 * With more files than this, resolving all calls gives the same rows.
 */
const MAX_CALL_SCOPE_FILES = 10_000;

/** Purge stale heuristics, resolve AST `calls`, optionally re-synthesize. */
export function runCallResolveAndSynthesis(
  db: CodemapDatabase,
  filePaths?: string[],
  heuristicCalls = getHeuristicCallsEnabled(),
): void {
  if (filePaths && filePaths.length > MAX_CALL_SCOPE_FILES) {
    filePaths = undefined;
  }
  if (heuristicCalls) {
    deleteHeuristicCalls(db, filePaths);
    resolveCalls(db, filePaths ? { filePaths } : undefined);
    synthesizeCallbackCalls(db, filePaths ? { filePaths } : undefined);
  } else {
    deleteHeuristicCalls(db);
    resolveCalls(db, filePaths ? { filePaths } : undefined);
  }
}

export function deleteFilesFromIndex(
  db: CodemapDatabase,
  deleted: string[],
  quiet?: boolean,
) {
  if (deleted.length === 0) return;
  const CHUNK = 500;
  for (let i = 0; i < deleted.length; i += CHUNK) {
    const batch = deleted.slice(i, i + CHUNK);
    const placeholders = batch.map(() => "?").join(",");
    db.run(`DELETE FROM files WHERE path IN (${placeholders})`, batch);
    // FK CASCADE doesn't reach `source_fts` (virtual table); mirror manually.
    deleteSourceFtsBatch(db, batch);
  }
  if (!quiet) {
    console.log(`  Removed ${deleted.length} deleted files from index`);
  }
}

export async function targetedReindex(
  db: CodemapDatabase,
  targetFiles: string[],
  quiet?: boolean,
  context = runtimeIndexContext(),
  performanceReport?: boolean,
) {
  const startTime = performance.now();
  createSchema(db);

  const existingPaths = new Set(getAllFileHashes(db).keys());
  for (const f of targetFiles) existingPaths.add(f);

  const elapsed = Math.round(performance.now() - startTime);
  if (!quiet) {
    console.log(
      `  Targeted reindex: ${targetFiles.length} files (setup ${elapsed}ms)`,
    );
  }

  return indexFiles(
    db,
    targetFiles,
    false,
    existingPaths,
    { quiet, performance: performanceReport },
    context,
  );
}

/**
 * Run read-only SQL and print results to stdout (`console.table`, or JSON when `opts.json`).
 * Does not throw on invalid SQL: prints an error and returns **1** (CLI-style). With **`json`**, errors are printed as **`{"error":"<message>"}`** on stdout.
 *
 * When `opts.summary` is true, only the row count is emitted — `{"count": N}` with `--json`,
 * `count: N` otherwise. The SQL still executes against the index; `--summary` filters output, not work.
 *
 * When `opts.changedFiles` is provided, rows are post-filtered to those whose path columns
 * (`path`, `file_path`, `from_path`, `to_path`, `resolved_path`) match at least one entry.
 * Rows with no recognised path column pass through (the filter cannot decide; pair with `--summary`
 * if the count of changed-touching rows is what's wanted).
 *
 * When `opts.recipeActions` is provided AND `opts.json` is true, each row gets an `actions`
 * key set to the same template (recipe-only feature; ad-hoc SQL never carries actions).
 * Rows that already define their own `actions` column are not overwritten.
 *
 * When `opts.rows` is provided, the statement is **not** executed: the caller already read those
 * rows (from the same snapshot) and owns `--changed-since` filtering, so nothing can change
 * between the artifact it wrote and the rows printed here.
 * Sets `PRAGMA query_only = 1` so ad-hoc CLI SQL cannot mutate the index (mirrors `queryRows`).
 * @returns **0** on success, **1** on SQL/runtime error.
 */
export function printQueryResult(
  sql: string,
  opts?: {
    json?: boolean;
    summary?: boolean;
    changedFiles?: Set<string> | undefined;
    recipeActions?: ReadonlyArray<unknown> | undefined;
    bindValues?: QueryBindValue[] | undefined;
    recipeId?: string | null | undefined;
    root?: string | undefined;
    /** User-supplied ad-hoc SQL: enables the read-only error translation. */
    adHoc?: boolean;
    /** Pre-read rows; when given, `sql` / `bindValues` / `changedFiles` are not used. */
    rows?: readonly unknown[] | undefined;
  },
): number {
  const json = opts?.json === true;
  const summary = opts?.summary === true;
  const changedFiles = opts?.changedFiles;
  const recipeActions = opts?.recipeActions;
  const preRead = opts?.rows;
  let db: CodemapDatabase | undefined;
  try {
    let rows: readonly unknown[];
    if (preRead !== undefined) {
      rows = preRead;
    } else {
      assertAdHocSqlAllowed(sql);
      db = openReadonlyDb();
      db.run("PRAGMA query_only = 1");
      assertSingleQueryStatement(sql);
      rows = db.query(sql).all(...(opts?.bindValues ?? []));
      if (changedFiles !== undefined) {
        rows = filterRowsByChangedFiles([...rows], changedFiles);
      }
      rows = hydrateEditRows([...rows], db, {
        recipeId: opts?.recipeId,
        root: opts?.root,
      });
    }
    if (summary) {
      if (json) {
        console.log(JSON.stringify({ count: rows.length }));
      } else {
        console.log(`count: ${rows.length}`);
      }
    } else if (json) {
      const enriched =
        recipeActions !== undefined && recipeActions.length > 0
          ? rows.map((row) => attachRecipeActions(row, recipeActions))
          : rows;
      console.log(JSON.stringify(enriched));
    } else if (rows.length === 0) {
      console.log("(no results)");
    } else {
      console.table(rows);
    }
    return 0;
  } catch (err) {
    const msg = enrichQueryError(
      err instanceof Error ? err.message : String(err),
      db,
      sql,
      { adHoc: opts?.adHoc === true },
    );
    if (json) {
      console.log(JSON.stringify({ error: msg }));
    } else {
      console.error(`Query error: ${msg}`);
    }
    return 1;
  } finally {
    if (db !== undefined) closeDb(db, { readonly: true });
  }
}

// Append the recipe's action template to a row without overwriting a pre-existing
// `actions` column from the SQL itself (recipe authors should never collide, but
// defensive: keep the SQL output authoritative).
function attachRecipeActions(
  row: unknown,
  actions: ReadonlyArray<unknown>,
): unknown {
  if (typeof row !== "object" || row === null) return row;
  const obj = row as Record<string, unknown>;
  if ("actions" in obj) return obj;
  return { ...obj, actions };
}

/**
 * Open the index, run SQL, return all rows, then close. Used by the public **`Codemap.query`** method.
 * Sets `PRAGMA query_only = 1` so DML/DDL slipping through programmatic `Codemap.query`,
 * `codemap apply` recipe SQL, the `cmd-query` paths, or `test:golden` errors at SQLite instead of mutating.
 * @throws On invalid SQL or database errors (same as `better-sqlite3`-style `.all()`).
 */
export function queryRows(
  sql: string,
  bindValues?: QueryBindValue[] | undefined,
  opts?: {
    recipeId?: string | null | undefined;
    root?: string | undefined;
    changedFiles?: Set<string> | undefined;
  },
): unknown[] {
  return withReadonlyQuery(sql, (db) => {
    let rows: unknown[] = db.query(sql).all(...(bindValues ?? []));
    if (opts?.changedFiles !== undefined) {
      rows = filterRowsByChangedFiles(rows, opts.changedFiles);
    }
    return hydrateEditRows(rows, db, {
      recipeId: opts?.recipeId,
      root: opts?.root,
    });
  });
}

/** Consume query results and their associated index metadata from one snapshot. */
export function withQueryRows<T>(
  sql: string,
  bindValues: QueryBindValue[] | undefined,
  consume: (rows: Record<string, unknown>[], db: CodemapDatabase) => T,
): T {
  return withReadonlyQuery(sql, (db) => {
    const read = () =>
      consume(
        db.query<Record<string, unknown>>(sql).all(...(bindValues ?? [])),
        db,
      );
    // The in-memory index is one handle used synchronously, so nothing can
    // commit in between. Its transactions take a write lock, which a read can't.
    return isEphemeralMode() ? read() : db.transaction(read)();
  });
}

function withReadonlyQuery<T>(sql: string, run: (db: CodemapDatabase) => T): T {
  assertAdHocSqlAllowed(sql);
  const db = openReadonlyDb();
  try {
    db.run("PRAGMA query_only = 1");
    assertSingleQueryStatement(sql);
    return run(db);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const enriched = enrichQueryError(message, db, sql);
    // `run` also throws errors of its own, whose class the callers check.
    if (err instanceof Error && enriched === message) throw err;
    throw new Error(enriched);
  } finally {
    closeDb(db, { readonly: true });
  }
}

function countFts5Rows(db: CodemapDatabase): number {
  const row = db
    .query<{ c: number }>("SELECT COUNT(*) AS c FROM source_fts")
    .get();
  return row?.c ?? 0;
}

/**
 * Best-effort FTS5 size telemetry. SQLite's `dbstat` virtual table requires
 * the SQLITE_ENABLE_DBSTAT_VTAB build flag (not always available); fall
 * back to file-bytes accounting via `sum(length(content))` so the line is
 * informational regardless of build flags. (`docs/plans/fts5-mermaid.md` Q7.)
 */
function formatFts5SizeDelta(db: CodemapDatabase): string {
  try {
    const row = db
      .query<{ b: number }>(
        "SELECT IFNULL(SUM(length(content)), 0) AS b FROM source_fts",
      )
      .get();
    const bytes = row?.b ?? 0;
    if (bytes < 1024) return `${bytes} B (uncompressed content)`;
    if (bytes < 1024 * 1024)
      return `${Math.round(bytes / 1024)} KB (uncompressed content)`;
    return `${(bytes / 1024 / 1024).toFixed(1)} MB (uncompressed content)`;
  } catch {
    return "size unknown";
  }
}
