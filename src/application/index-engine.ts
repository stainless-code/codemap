import { spawnSync } from "node:child_process";
import { appendFileSync, closeSync, openSync, readSync, rmSync } from "node:fs";
import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import type { Stats } from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  normalize,
  posix,
  sep,
} from "node:path";
import { deserialize, serialize } from "node:v8";
import {
  constants as zlibConstants,
  zstdCompressSync,
  zstdDecompressSync,
} from "node:zlib";

import { DEFAULT_INCLUDE_PATTERNS, isDefaultInclude } from "../config";
import type { ResolvedCodemapConfig } from "../config";
import { LANG_MAP } from "../constants";
import {
  openReadonlyDb,
  closeDb,
  createSchema,
  createTables,
  createBaseIndexes,
  createResolutionIndexes,
  dropAll,
  getMeta,
  setMeta,
  clearFileData,
  deleteFileData,
  insertFile,
  insertParseErrors,
  countParseErrorFiles,
  filesWithCallsThrough,
  firstSymbolIdAfter,
  insertSymbols,
  maxSymbolId,
  replaceSymbols,
  insertImports,
  insertImportsWithSpecifiers,
  insertScopes,
  insertReferences,
  insertPackedCalls,
  insertPackedReferences,
  insertFileMetrics,
  insertFunctionParams,
  insertRuntimeMarkers,
  insertTestSuites,
  insertExports,
  insertComponents,
  insertDependencies,
  insertMarkers,
  insertSuppressions,
  insertCssVariables,
  insertCssClasses,
  insertCssKeyframes,
  insertTypeMembers,
  insertTypeHeritage,
  insertCalls,
  insertDynamicImports,
  insertAsyncCalls,
  insertTryCatchRows,
  getAllFileHashes,
  META_CLONES_ENABLED_KEY,
  stampSchemaVersion,
} from "../db";
import type {
  CodemapDatabase,
  DependencyRow,
  DynamicImportRow,
  ImportKind,
  ImportRow,
} from "../db";
import { createDiskSpelling, foldPath } from "../disk-spelling";
import type { DiskSpelling } from "../disk-spelling";
import { filterRowsByChangedFiles } from "../git-changed";
import { gitSpawnEnv } from "../git-env";
import { globSync } from "../glob-sync";
import { hashContent } from "../hash";
import { PackageLoadError } from "../lazy-packages";
import { createOwnPackages, packageNameOfSpecifier } from "../own-packages";
import type { PackedFile } from "../packed-rows";
import type { ParsedFile } from "../parse-worker";
import {
  canonicalFsPath,
  indexablePathStat,
  projectRelativePathFromResolved,
} from "../path-containment";
import { getRuntimeModuleResolver, isStylesheet } from "../resolver";
import type { ModuleResolver } from "../resolver";
import {
  getCodemapConfig,
  getProjectRoot,
  isEphemeralMode,
  isPathExcluded,
} from "../runtime";
import {
  ParseWorkers,
  parseFilesParallel,
  parseLaneCount,
} from "../worker-pool";
import { answerActions, stderrNotes } from "./answer-notes";
import { insertDecorators } from "./behavioral-persist";
import type { StoredSymbols } from "./behavioral-persist";
import {
  canHideNames,
  createBindingResolveScope,
  filesAskingForNames,
  filesImportingNames,
  persistBindings,
  persistReExportChains,
  rebuildBindings,
  resolveBindings,
} from "./bindings-engine";
import { isBundledFile } from "./bundled-files";
import { resolveCalls } from "./call-resolver";
import {
  cacheCloneTokenStream,
  persistCloneDetection,
} from "./clone-detection";
import { persistModuleCycles } from "./cycles-engine";
import { persistPackages } from "./declared-packages";
import { hydrateEditRows } from "./edit-rows";
import { appendIndexError } from "./error-log";
import { persistFileBarrelFlags } from "./file-graph-flags";
import { planReplacement } from "./file-surface";
import type { FileReplacement } from "./file-surface";
import {
  GIT_PATH_BUFFER_BYTES,
  includeMatcher,
  LISTED,
  parseListedFiles,
  readGitTree,
} from "./git-tree";
import type { GitTree } from "./git-tree";
import {
  persistTypeHeritageResolution,
  resolveTypeHeritage,
  expandHeritageResolveScope,
  withBarrels,
} from "./heritage-resolver";
import { readMeta } from "./index-coverage";
import { reportIndexProgress } from "./index-lock";
import { persistJsxElementsAndAttributes } from "./jsx-persist";
import type { PhaseRecorder } from "./phase-recorder";
import type { QueryBindValue } from "./query-engine";
import { assertSingleQueryStatement, enrichQueryError } from "./query-errors";
import { getQueryRecipeGroup } from "./query-recipes";
import { assertAdHocSqlAllowed } from "./recipes-loader";
import type { RecipeAction } from "./recipes-loader";
import { countFindings } from "./row-groups";
import { haveTestGlobalsChanged } from "./test-globals";
import { findTrackedExceptions } from "./tracked-exceptions";
import type { IndexRunStats, IndexTableStats } from "./types";

export interface IndexContext {
  readonly config: ResolvedCodemapConfig;
  readonly resolver: ModuleResolver;
  readonly isExtractedCommit?: boolean | undefined;
}

export function runtimeIndexContext(): IndexContext {
  return { config: getCodemapConfig(), resolver: getRuntimeModuleResolver() };
}

export const VALID_EXTENSIONS = new Set(Object.keys(LANG_MAP));

export function normalizeProjectPath(
  root: string,
  path: string,
): string | null {
  const relativePath = isAbsolute(path) ? pathBelow(root, path) : path;
  if (relativePath === null) return null;
  const normalized = normalize(relativePath).split(sep).join("/");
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

function pathBelow(root: string, path: string): string | null {
  return (
    projectRelativePathFromResolved(root, path) ??
    projectRelativePathFromResolved(
      canonicalFsPath(root),
      join(canonicalFsPath(dirname(path)), basename(path)),
    )
  );
}

/**
 * Whether a normalized project-relative path can be read as index input: no
 * component is a symbolic link, matching full-index discovery.
 */
export function isIndexableProjectPath(
  root: string,
  relPath: string,
  safeDirs: Set<string> = new Set(),
): boolean {
  return indexablePathStat(root, relPath, safeDirs) !== null;
}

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
    | "asyncCalls"
    | "tryCatchRows"
    | "decorators"
  >,
  stored: number | StoredSymbols,
) {
  if (data.jsxElements?.length || data.jsxAttributes?.length) {
    persistJsxElementsAndAttributes(
      db,
      data.jsxElements ?? [],
      data.jsxAttributes ?? [],
    );
  }
  if (data.asyncCalls?.length) insertAsyncCalls(db, data.asyncCalls);
  if (data.tryCatchRows?.length) insertTryCatchRows(db, data.tryCatchRows);
  if (data.decorators?.length)
    insertDecorators(db, relPath, data.decorators, stored);
}

export function listGitFiles({
  root,
  excludeDirNames,
}: Pick<
  ResolvedCodemapConfig,
  "root" | "excludeDirNames"
>): Set<string> | null {
  const result = spawnSync("git", LISTED, {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, LC_ALL: "C" },
    maxBuffer: GIT_PATH_BUFFER_BYTES,
  });
  if (result.status === 0)
    return parseListedFiles(result.stdout, excludeDirNames);
  if (
    (result.error &&
      "code" in result.error &&
      result.error.code === "ENOENT") ||
    result.stderr?.includes("not a git repository") ||
    result.stderr?.includes("this operation must be run in a work tree")
  ) {
    return null;
  }
  throw (
    result.error ?? new Error(`git ls-files failed: ${result.stderr.trim()}`)
  );
}

/** `ts` as `[tT][sS]`: ignoring case in the glob library would also skip `Build`. */
export const DEFAULT_INCLUDE_GLOBS = DEFAULT_INCLUDE_PATTERNS.map((pattern) =>
  pattern.replace(
    /[a-z]/gi,
    (letter) => `[${letter.toLowerCase()}${letter.toUpperCase()}]`,
  ),
);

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

const belowFolders = (names: ReadonlySet<string>): string[] =>
  [...names].map((name) => `**/${name}/**`);

export function collectFiles({
  config,
  isExtractedCommit,
  bundled,
  gitFiles = isExtractedCommit ? null : listGitFiles(config),
}: Pick<IndexContext, "config" | "isExtractedCommit"> & {
  bundled?: string[];
  gitFiles?: ReadonlySet<string> | null | undefined;
}): string[] {
  const { root, include } = config;
  const excluded = isExtractedCommit
    ? config.excludeTrackedDirNames
    : config.excludeDirNames;
  const patterns = isDefaultInclude(include) ? DEFAULT_INCLUDE_GLOBS : include;
  const matches = globSync(patterns, root, { ignore: belowFolders(excluded) });
  if (sharedFolderIsLinked(root, matches)) return [];
  const files = matches.filter((path) => !isPathExcluded(path, excluded));
  const exceptions = gitFiles
    ? pickIncluded(config, findTrackedExceptions(config, gitFiles))
    : [];
  const kept = new Set<string>();
  for (const path of new Set([
    ...keepGitFiles(root, files, gitFiles),
    ...exceptions,
  ])) {
    if (isBundledFile(config, path)) bundled?.push(path);
    else kept.add(path);
  }
  return [...kept].sort();
}

function pickIncluded(
  { root, include, excludeTrackedDirNames }: ResolvedCodemapConfig,
  paths: string[],
): string[] {
  if (paths.length === 0) return paths;
  const isIncluded = includeMatcher(include);
  if (isIncluded !== undefined) return paths.filter(isIncluded);
  const ignore = belowFolders(excludeTrackedDirNames);
  const matches = new Set(globSync(include, root, { ignore }));
  return paths.filter((path) => matches.has(path));
}

function keepGitFiles(
  root: string,
  paths: readonly string[],
  gitFiles: ReadonlySet<string> | null,
): string[] {
  if (gitFiles === null) return [...paths];
  const files: string[] = [];
  const unlisted: string[] = [];
  for (const path of paths) {
    if (gitFiles.has(path)) files.push(path);
    else unlisted.push(path);
  }
  if (unlisted.length > 0 && createDiskSpelling(root) !== undefined) {
    const listed = new Set([...gitFiles].map(foldPath));
    files.push(...unlisted.filter((path) => listed.has(foldPath(path))));
  }
  return files;
}

export function keepIncludedFiles(
  config: ResolvedCodemapConfig,
  paths: readonly string[],
): string[] {
  const { root, include } = config;
  const isIncluded = includeMatcher(include);
  if (isIncluded !== undefined) {
    return keepGitFiles(
      root,
      paths.filter(isIncluded),
      listGitFiles(config),
    ).filter((path) => !isBundledFile(config, path));
  }
  const all = new Set(collectFiles({ config }));
  return normalizeTargets(root, paths).filter((path) => all.has(path));
}

export function normalizeTargets(
  root: string,
  paths: readonly string[],
): string[] {
  const spell = createDiskSpelling(root) ?? ((path: string) => path);
  return [
    ...new Set(
      paths
        .map((path) => normalizeProjectPath(root, path))
        .filter((path) => path !== null)
        .map(spell),
    ),
  ];
}

export const META_LEFT_OUT_FILES = "left_out_files";
export const META_FILES_LISTED_AT = "files_listed_at";
/** External: some file systems store times in steps of two seconds. */
const FOLDER_TIME_STEP_MS = 2_000;

export interface IndexedFilesLook {
  files: { path: string; last_modified: number; mtime: number | undefined }[];
  folderChangedAt(folder: string): number | undefined;
}

/**
 * Git reports a file as deleted once a link leads to it, and
 * {@link getChangedFiles} looks at those that Git doesn't watch.
 */
export function lookAtIndexedFiles(
  db: CodemapDatabase,
  { root, excludeTrackedDirNames }: ResolvedCodemapConfig,
): IndexedFilesLook {
  const safeDirs = new Set<string>();
  const folders = new Map<string, number | undefined>();
  const folderChangedAt = (folder: string): number | undefined => {
    if (folders.has(folder)) return folders.get(folder);
    const stat =
      folder === ""
        ? statSync(root, { throwIfNoEntry: false })
        : indexablePathStat(root, folder, safeDirs);
    const time = stat?.isDirectory()
      ? Math.max(stat.ctimeMs, stat.mtimeMs)
      : undefined;
    folders.set(folder, time);
    return time;
  };
  const excluded = new Map<string, boolean>();
  const isExcluded = (path: string): boolean => {
    const folder = folderOf(path);
    let result = excluded.get(folder);
    if (result === undefined) {
      result = isPathExcluded(folder, excludeTrackedDirNames);
      excluded.set(folder, result);
    }
    const name = folder === "" ? path : path.slice(folder.length + 1);
    return result || excludeTrackedDirNames.has(name);
  };
  const timeOf = (path: string): number | undefined => {
    if (isExcluded(path)) return undefined;
    try {
      const stat = lstatSync(`${root}/${path}`, { throwIfNoEntry: false });
      return stat?.isFile() ? stat.mtimeMs : undefined;
    } catch {
      return undefined;
    }
  };
  const files = db
    .query<{
      path: string;
      last_modified: number;
    }>("SELECT path, last_modified FROM files")
    .all()
    .map(({ path, last_modified }) => ({
      path,
      last_modified,
      mtime: timeOf(path),
    }));
  return { files, folderChangedAt };
}

function spellGitFiles(
  files: Iterable<string>,
  spell: DiskSpelling,
  { include }: ResolvedCodemapConfig,
  indexed: ReadonlySet<string>,
  folderChangedAt: IndexedFilesLook["folderChangedAt"],
  listedAt: number,
): Set<string> {
  const unchanged = new Map<string, boolean>();
  const isUnchanged = (folder: string): boolean => {
    let result = unchanged.get(folder);
    if (result === undefined) {
      const time = folderChangedAt(folder);
      result =
        time !== undefined &&
        time < listedAt - FOLDER_TIME_STEP_MS &&
        (folder === "" || isUnchanged(folderOf(folder)));
      unchanged.set(folder, result);
    }
    return result;
  };
  const isIncluded = includeMatcher(include, true) ?? (() => true);
  const result = new Set<string>();
  for (const path of files) {
    const keep = indexed.has(path)
      ? isUnchanged(folderOf(path))
      : !isIncluded(path);
    result.add(keep ? path : spell(path));
  }
  return result;
}

function folderOf(path: string): string {
  return path.slice(0, Math.max(0, path.lastIndexOf("/")));
}

function findNewFiles(
  config: ResolvedCodemapConfig,
  tree: GitTree,
  indexed: ReadonlySet<string>,
  leftOut: string[],
): string[] {
  const { root, include, excludeTrackedDirNames } = config;
  const safeDirs = new Set<string>();
  const isIncluded = includeMatcher(include);
  if (isIncluded === undefined) {
    return collectFiles({
      config,
      bundled: leftOut,
      gitFiles: tree.files,
    }).filter((path) => !indexed.has(path));
  }
  return [...tree.files].filter((path) => {
    const isNew =
      !indexed.has(path) &&
      isIncluded(path) &&
      !isPathExcluded(path, excludeTrackedDirNames) &&
      indexablePathStat(root, path, safeDirs)?.isFile() === true;
    if (!isNew || !isBundledFile(config, path)) return isNew;
    leftOut.push(path);
    return false;
  });
}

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

export interface TouchedFile {
  path: string;
  last_modified: number;
}

export interface ChangedFiles {
  changed: string[];
  deleted: string[];
  existingPaths: Set<string>;
  sourceCache: ChangedSourceCache;
  /** Existing `files.content_hash` map (all indexed paths) — reused by indexFiles to skip its own getAllFileHashes call; read when first used. */
  readonly existingHashes: Map<string, string>;
  leftOut?: string[];
  unreadable?: UnreadableFile[];
  touched?: TouchedFile[];
}

const META_PROJECT_ROOT = "project_root";

export function isMovedIndex(db: CodemapDatabase, root: string): boolean {
  const indexedRoot = readMeta(db, META_PROJECT_ROOT);
  return indexedRoot !== undefined && indexedRoot !== root;
}

export function getChangedFiles(
  db: CodemapDatabase,
  config?: ResolvedCodemapConfig,
  tree?: GitTree,
  look?: IndexedFilesLook,
  isExtractedCommit = false,
): ChangedFiles | null {
  const lastCommit = getMeta(db, "last_indexed_commit");
  if (lastCommit === undefined) return null;

  try {
    const resolved = config ?? getCodemapConfig();
    const { root, excludeTrackedDirNames } = resolved;
    const diffDeletedFromCommit: string[] = [];
    let diffFiles: string[] = [];
    let snapshotPaths: Set<string> | undefined;
    const leftOut: string[] = [];
    if (isExtractedCommit || lastCommit === "") {
      if (!isExtractedCommit && getCurrentCommit(root) !== "") return null;
      snapshotPaths = new Set(
        collectFiles({ config: resolved, isExtractedCommit, bundled: leftOut }),
      );
    } else {
      tree ??= readGitTree(resolved);
      if (tree === undefined) return null;
      if (tree.head !== lastCommit) {
        const diffResult = spawnSync(
          "git",
          [
            "diff",
            "--name-status",
            "-z",
            "--no-renames",
            "--relative",
            `${lastCommit}..${tree.head}`,
          ],
          {
            cwd: root,
            maxBuffer: GIT_PATH_BUFFER_BYTES,
          },
        );
        if (diffResult.status !== 0) return null;

        // External: the --name-status -z records are STATUS NUL path NUL pairs (paths unquoted).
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
      }
      diffFiles = diffFiles.concat(tree.dirty);
    }
    look ??= lookAtIndexedFiles(db, resolved);
    const indexed = new Set(look.files.map((file) => file.path));
    let hashes: Map<string, string> | undefined;
    const existingHashes = () => (hashes ??= getAllFileHashes(db));
    const spell = tree && createDiskSpelling(root);
    if (tree !== undefined && spell !== undefined) {
      const listedAt = Number(getMeta(db, META_FILES_LISTED_AT) ?? 0);
      const files = spellGitFiles(
        tree.files,
        spell,
        resolved,
        indexed,
        look.folderChangedAt,
        listedAt,
      );
      tree = { ...tree, files, unwatched: tree.unwatched?.map(spell) };
      diffFiles = diffFiles.map(spell);
    }
    const isIncluded = includeMatcher(resolved.include);
    const candidates =
      snapshotPaths ??
      new Set(
        diffFiles.filter((path) => {
          if (isPathExcluded(path, excludeTrackedDirNames)) return false;
          return indexed.has(path) || isIncluded?.(path) === true;
        }),
      );

    const safeDirs = new Set<string>();
    const statSafe = (path: string): Stats | null =>
      indexablePathStat(root, path, safeDirs);
    const ignored = new Set<string>();
    if (tree !== undefined) {
      for (const path of findNewFiles(resolved, tree, indexed, leftOut)) {
        candidates.add(path);
      }
      for (const path of [...indexed, ...candidates]) {
        if (!tree.files.has(path)) ignored.add(path);
      }
    }
    const changed: string[] = [];
    const unreadable: UnreadableFile[] = [];
    const deleted = new Set(diffDeletedFromCommit);
    const checkCleanPaths =
      snapshotPaths === undefined && getMeta(db, "indexed_at") !== undefined;
    const unwatched = tree?.unwatched && new Set(tree.unwatched);
    const isBehindLink = (path: string) =>
      snapshotPaths === undefined &&
      unwatched?.has(path) !== false &&
      statSafe(path) === null;
    const isMoved = isMovedIndex(db, root);
    const touchedAt = new Map<string, number>();
    for (const { path, last_modified, mtime } of look.files) {
      if (
        mtime === undefined ||
        ignored.has(path) ||
        snapshotPaths?.has(path) === false ||
        isBehindLink(path)
      ) {
        deleted.add(path);
        continue;
      }

      deleted.delete(path);
      const isTouched = Math.floor(mtime) !== last_modified;
      if (isTouched) touchedAt.set(path, Math.floor(mtime));
      if (isMoved || (checkCleanPaths && isTouched)) candidates.add(path);
    }
    const sourceCache: ChangedSourceCache = new Map();
    const touched: TouchedFile[] = [];

    for (const f of candidates) {
      if (ignored.has(f)) continue;
      if (
        (snapshotPaths === undefined && statSafe(f) === null) ||
        isBundledFile(resolved, f)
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
      if (existingHashes().get(f) !== hash) {
        changed.push(f);
        sourceCache.set(f, { source, hash });
      } else {
        const time = touchedAt.get(f);
        if (time !== undefined) touched.push({ path: f, last_modified: time });
      }
    }

    // Only indexed paths can be deleted. `git status` keeps listing an
    // uncommitted deletion after an earlier run removed it (#369).
    const deletedIndexed = [...deleted].filter((path) => indexed.has(path));
    const existingPaths = indexed;
    for (const path of deletedIndexed) existingPaths.delete(path);

    return {
      changed,
      deleted: deletedIndexed,
      existingPaths,
      sourceCache,
      get existingHashes() {
        return existingHashes();
      },
      leftOut,
      unreadable,
      touched,
    };
  } catch {
    return null;
  }
}

const REBUILD_FROM_FILES = 50;
const REBUILD_FROM_SHARE = 1 / 3;

export function isRebuildFaster({
  changed,
  existingPaths,
}: Pick<ChangedFiles, "changed" | "existingPaths">): boolean {
  return (
    changed.length >= REBUILD_FROM_FILES &&
    changed.length > existingPaths.size * REBUILD_FROM_SHARE
  );
}

export function getCurrentCommit(root = getProjectRoot()): string {
  const result = spawnSync("git", ["rev-parse", "HEAD"], {
    cwd: root,
    env: gitSpawnEnv(root),
  });
  return result.status === 0 ? result.stdout.toString().trim() : "";
}

function reportParseError(
  stateDir: string,
  relPath: string,
  reason: string,
): void {
  console.error(`  Parse error in ${relPath}: ${reason}`);
  appendToErrorLogBestEffort(stateDir, relPath, reason);
}

function appendToErrorLogBestEffort(
  stateDir: string,
  relPath: string,
  reason: string,
): void {
  try {
    appendIndexError(stateDir, relPath, reason);
  } catch {}
}

function isVanishedReadError(reason: string): boolean {
  return /^(ENOENT|ENOTDIR)\b/.test(reason);
}

function isUnreadableReason(reason: string): boolean {
  return !isVanishedReadError(reason) && !/^EISDIR\b/.test(reason);
}

function shortReadReason(reason: string): string {
  const noPath = reason.split(", open '")[0] ?? reason;
  return noPath.replace(/^[A-Z]+:\s*/, "");
}

export interface UnreadableFile {
  file_path: string;
  reason: string;
}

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
  leftOutAdded: ReadonlySet<string>,
  isMoved: boolean,
  { config, resolver }: IndexContext,
): string[] {
  const { root } = config;
  const changed = new Set<string>();
  for (const path of removedPaths) {
    const onDisk = existsSync(join(root, path)) && isBundledFile(config, path);
    for (const sql of [
      ...(onDisk
        ? []
        : [
            "UPDATE imports SET resolved_path = NULL WHERE resolved_path = ? RETURNING file_path",
            "UPDATE dynamic_imports SET resolved_path = NULL WHERE resolved_path = ? RETURNING file_path",
          ]),
      "DELETE FROM dependencies WHERE to_path = ? RETURNING from_path AS file_path",
    ]) {
      for (const row of db.query<{ file_path: string }>(sql).all(path)) {
        changed.add(row.file_path);
      }
    }
  }

  const { packagesAround } = createOwnPackages(root);
  const changedPackages = new Set(
    [...removedPaths, ...addedPaths].flatMap((path) =>
      packagesAround(posix.dirname(path)).map(({ name }) => name),
    ),
  );
  const isChangedPackage = (specifier: string): boolean =>
    changedPackages.has(packageNameOfSpecifier(specifier));
  const resolveLocal = resolver.createLocalModuleResolver(isChangedPackage);
  const canLeadElsewhere = (file: string, specifier: string): boolean =>
    isMoved || isStylesheet(file) || isChangedPackage(specifier);
  for (const { candidates, update, resolve } of [
    {
      candidates: `SELECT id, file_path, source, resolved_path, kind FROM imports`,
      update: "UPDATE imports SET resolved_path = ? WHERE id = ?",
      resolve: isMoved ? resolver.resolveModuleSpecifier : resolveLocal,
    },
    {
      candidates: `SELECT id, file_path, source_text AS source, resolved_path, 'import' AS kind FROM dynamic_imports
                   WHERE source_kind = 'literal' AND source_text <> ''`,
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
      .all();
    for (const row of rows) {
      if (parsedPaths.has(row.file_path)) continue;
      const canMove =
        row.resolved_path === null ||
        addedPaths.size > 0 ||
        leftOutAdded.size > 0 ||
        canLeadElsewhere(row.file_path, row.source);
      if (!canMove) continue;
      const target = resolve(join(root, row.file_path), row.source, row.kind);
      if (canLeadElsewhere(row.file_path, row.source)) {
        const isNewEdge = target !== null && addedPaths.has(target);
        if (target === row.resolved_path && !isNewEdge) continue;
      } else if (
        !target ||
        !(
          (row.resolved_path === null ? indexedPaths : addedPaths).has(
            target,
          ) || leftOutAdded.has(target)
        )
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

function resolveIndexedReExport(
  absoluteFilePath: string,
  source: string,
  indexedPaths: Set<string>,
  resolver: ModuleResolver,
): string | null {
  const target = resolver.resolveModuleSpecifier(absoluteFilePath, source);
  return target && indexedPaths.has(target) ? target : null;
}

const PROGRESS_EVERY_FILES = 250;

const REBUILD_BATCH_FILES = 100;

/** With one, the workers stand still whenever an insert takes longer than the parsing. */
const MAX_PARSING_BATCHES = 2;

function dropEdgesToMissingFiles(db: CodemapDatabase): void {
  db.run(
    "DELETE FROM dependencies WHERE to_path NOT IN (SELECT path FROM files)",
  );
  db.run(
    "UPDATE exports SET re_export_resolved_path = NULL WHERE re_export_resolved_path NOT IN (SELECT path FROM files)",
  );
}

/**
 * A nested one would be a savepoint, and while that is open SQLite takes
 * milliseconds for each JSX element, because their table references itself.
 */
function insertParsedResults(
  db: CodemapDatabase,
  results: PackedFile[],
  indexedPaths: Set<string>,
  { config: { root, stateDir, clones }, resolver }: IndexContext,
  progress = { done: 0, total: results.length },
  replacements?: ReadonlyMap<string, FileReplacement>,
) {
  let indexed = 0;
  const unreadable: UnreadableFile[] = [];

  for (const [index, parsed] of results.entries()) {
    if (index % PROGRESS_EVERY_FILES === 0) {
      reportIndexProgress(stateDir, {
        done: progress.done + index,
        total: progress.total,
      });
    }
    if (parsed.error) {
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

    const replacement = replacements?.get(parsed.relPath);
    insertFile(db, parsed.fileRow, replacement !== undefined);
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
        let stored: number | StoredSymbols;
        if (replacement !== undefined) {
          const symbols = parsed.symbols ?? [];
          const ids = replaceSymbols(db, symbols, replacement.keptIds);
          stored = { symbols, ids };
        } else {
          stored = maxSymbolId(db);
          if (parsed.symbols?.length) insertSymbols(db, parsed.symbols);
        }

        const deps: DependencyRow[] = [];
        if (parsed.imports?.length || parsed.importSpecifiers?.length) {
          if (parsed.imports?.length) {
            deps.push(
              ...resolver.resolveImports(absPath, parsed.imports, indexedPaths),
            );
          }
          insertImportsWithSpecifiers(
            db,
            parsed.imports ?? [],
            parsed.importSpecifiers ?? [],
          );
        }
        if (parsed.scopes?.length) insertScopes(db, parsed.scopes);
        if (parsed.references?.length) insertReferences(db, parsed.references);
        if (parsed.packedReferences) {
          insertPackedReferences(db, parsed.relPath, parsed.packedReferences);
        }
        if (parsed.fileMetrics) insertFileMetrics(db, [parsed.fileMetrics]);
        if (parsed.functionParams?.length)
          insertFunctionParams(db, parsed.functionParams);
        if (parsed.runtimeMarkers?.length)
          insertRuntimeMarkers(db, parsed.runtimeMarkers);
        if (parsed.testSuites?.length) insertTestSuites(db, parsed.testSuites);

        if (parsed.exports?.length) {
          const targets = new Map<string, string | null>();
          for (const row of parsed.exports) {
            const source = row.re_export_source;
            if (row.is_re_export !== 1 || !source) continue;
            if (!targets.has(source)) {
              targets.set(
                source,
                resolveIndexedReExport(absPath, source, indexedPaths, resolver),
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
        const { calls = [], packedCalls } = parsed;
        if (calls.length > 0 || packedCalls?.values.length) {
          const symbolIds =
            typeof stored === "number"
              ? firstSymbolIdAfter(db, stored)
              : stored.ids;
          insertCalls(db, calls, symbolIds);
          if (packedCalls) {
            insertPackedCalls(db, parsed.relPath, packedCalls, symbolIds);
          }
        }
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
        persistTierSubstrate(db, parsed.relPath, parsed, stored);
      }
      if (parsed.suppressions?.length)
        insertSuppressions(db, parsed.suppressions);
    } catch (err) {
      if (err instanceof PackageLoadError) throw err;
      reportParseError(
        stateDir,
        parsed.relPath,
        err instanceof Error ? err.message : String(err),
      );
    }

    indexed++;
  }

  return { indexed, unreadable };
}

export function fetchTableStats(db: CodemapDatabase): IndexTableStats {
  const row = db
    .query<IndexTableStats>(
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
  return row;
}

interface UpdateScope {
  parsed: string[];
  bindings: string[];
  heritage: string[];
  calls: string[];
  callers: string[];
  changed: string[];
  filesMoved: boolean;
  cycles: boolean;
  reExports: boolean;
  imports: boolean;
}

export interface IndexFilesResult extends Omit<IndexRunStats, "stats"> {
  stats?: IndexTableStats | undefined;
  importsChanged: boolean;
}

const PROBE_SIDE = process.env.CODEMAP_PROBE_SIDE ?? "";
const PROBE_DROP = new Set(
  (PROBE_SIDE === "write"
    ? "uses,calls"
    : (process.env.CODEMAP_PROBE_DROP ?? "")
  ).split(","),
);
const PROBE_ADD = process.env.CODEMAP_PROBE_ADD === "1";
const PROBE_ONLY = process.env.CODEMAP_PROBE_ONLY === "1";
const PROBE_ADDED_TABLES = PROBE_ONLY
  ? ["references", "scopes", "bindings", "calls", "call_sources"]
  : [
      "references",
      "scopes",
      "bindings",
      "calls",
      "call_sources",
      "jsx_elements",
      "jsx_attributes",
      "async_calls",
      "try_catch",
      "decorators",
      "runtime_markers",
      "components",
      "type_members",
      "type_heritage",
      "function_params",
      "markers",
      "css_variables",
      "css_classes",
      "css_keyframes",
    ];

const PROBE_USES_FIELDS = [
  "packedReferences",
  "references",
  "scopes",
  "packedCalls",
  "calls",
] as const;
const PROBE_REST_FIELDS = [
  "packedReferences",
  "references",
  "scopes",
  "packedCalls",
  "calls",
  "jsxElements",
  "jsxAttributes",
  "asyncCalls",
  "tryCatchRows",
  "decorators",
  "runtimeMarkers",
  "components",
  "typeMembers",
  "typeHeritage",
  "functionParams",
  "markers",
  "cssVariables",
  "cssClasses",
  "cssKeyframes",
] as const;

function probeSplit(results: PackedFile[], side: string): void {
  const rest = results.map((p) => {
    const kept: Record<string, unknown> = {
      relPath: p.relPath,
      category: p.category,
    };
    const from = p as unknown as Record<string, unknown>;
    for (const field of PROBE_ONLY ? PROBE_USES_FIELDS : PROBE_REST_FIELDS) {
      kept[field] = from[field];
      from[field] = undefined;
    }
    return kept;
  });
  const bytes = zstdCompressSync(serialize(rest), {
    params: { [zlibConstants.ZSTD_c_compressionLevel]: 1 },
  });
  const head = Buffer.alloc(4);
  head.writeUInt32LE(bytes.length);
  appendFileSync(side, Buffer.concat([head, bytes]));
}

function* probeReadSide(side: string): Generator<PackedFile[]> {
  const file = openSync(side, "r");
  const head = Buffer.alloc(4);
  while (readSync(file, head, 0, 4, null) === 4) {
    const bytes = Buffer.alloc(head.readUInt32LE());
    readSync(file, bytes, 0, bytes.length, null);
    yield deserialize(zstdDecompressSync(bytes)) as PackedFile[];
  }
  closeSync(file);
}

function probeInsertRest(db: CodemapDatabase, results: PackedFile[]): void {
  const first = db.query<{ m: number | null }>(
    "SELECT MIN(id) AS m FROM symbols WHERE file_path = ?",
  );
  for (const parsed of results) {
    if (parsed.error) continue;
    const path = parsed.relPath;
    if (PROBE_ONLY) {
      if (parsed.scopes?.length) insertScopes(db, parsed.scopes);
      if (parsed.packedReferences) {
        insertPackedReferences(db, path, parsed.packedReferences);
      }
      if (parsed.packedCalls?.values.length) {
        insertPackedCalls(
          db,
          path,
          parsed.packedCalls,
          first.get(path)?.m ?? undefined,
        );
      }
      continue;
    }
    if (parsed.markers?.length) insertMarkers(db, parsed.markers);
    if (parsed.cssVariables?.length)
      insertCssVariables(db, parsed.cssVariables);
    if (parsed.cssClasses?.length) insertCssClasses(db, parsed.cssClasses);
    if (parsed.cssKeyframes?.length)
      insertCssKeyframes(db, parsed.cssKeyframes);
    if (parsed.category !== "ts") continue;
    if (parsed.scopes?.length) insertScopes(db, parsed.scopes);
    if (parsed.packedReferences) {
      insertPackedReferences(db, path, parsed.packedReferences);
    }
    if (parsed.functionParams?.length) {
      insertFunctionParams(db, parsed.functionParams);
    }
    if (parsed.runtimeMarkers?.length) {
      insertRuntimeMarkers(db, parsed.runtimeMarkers);
    }
    if (parsed.components?.length) insertComponents(db, parsed.components);
    if (parsed.typeMembers?.length) insertTypeMembers(db, parsed.typeMembers);
    if (parsed.typeHeritage?.length)
      insertTypeHeritage(db, parsed.typeHeritage);
    const firstId = first.get(path)?.m ?? undefined;
    if (parsed.packedCalls?.values.length) {
      insertPackedCalls(db, path, parsed.packedCalls, firstId);
    }
    persistTierSubstrate(db, path, parsed, (firstId ?? 1) - 1);
  }
}

export async function indexFiles(
  db: CodemapDatabase,
  filePaths: string[],
  fullRebuild: boolean,
  knownIndexedPaths?: Set<string>,
  options?: {
    quiet?: boolean;
    phases?: PhaseRecorder;
    commit?: string;
    sourceCache?: ChangedSourceCache;
    existingHashes?: Map<string, string>;
    deletedPaths?: string[];
    leftOut?: { added: readonly string[]; gone: readonly string[] };
    batchFiles?: number;
  },
  context = runtimeIndexContext(),
): Promise<IndexFilesResult> {
  const { config, resolver } = context;
  const { root } = config;
  const quiet = options?.quiet ?? false;
  const phases = options?.phases;
  const startTime = performance.now();

  if (fullRebuild) {
    // Resolver inputs (the tsconfig chain, every in-root and ancestor
    // package.json) are part of the extraction fingerprint, so a forced
    // rebuild must resolve imports from the contents the new fingerprint
    // describes.
    resolver.refreshModuleResolution();
    if (PROBE_ADD) {
      const names = PROBE_ADDED_TABLES.map((t) => `'${t}'`).join();
      for (const { name } of db
        .query<{ name: string }>(
          `SELECT name FROM sqlite_schema WHERE type = 'index' AND sql IS NOT NULL AND tbl_name IN (${names})`,
        )
        .all())
        db.run(`DROP INDEX "${name}"`);
    } else {
      dropAll(db);
      createTables(db);
    }
    setMeta(db, META_CLONES_ENABLED_KEY, config.clones.enabled ? "1" : "0");
    stampSchemaVersion(db);
  } else {
    createSchema(db);
  }
  const isMoved = !fullRebuild && isMovedIndex(db, root);

  const safeFilePaths = fullRebuild ? filePaths : [];
  const rejectedFilePaths: string[] = fullRebuild ? [] : [];
  if (!fullRebuild) {
    const safeDirs = new Set<string>();
    for (const path of filePaths) {
      if (
        isIndexableProjectPath(root, path, safeDirs) &&
        !isBundledFile(config, path)
      )
        safeFilePaths.push(path);
      else rejectedFilePaths.push(path);
    }
  }
  const indexedPaths = knownIndexedPaths ?? new Set(safeFilePaths);

  let indexed = 0;
  let skipped = 0;
  let parseFailures = 0;
  let update: UpdateScope | undefined;

  if (fullRebuild) {
    // Inserting in path order keeps B-tree pages local (architecture.md §
    // Sorted inserts).
    const paths = [...safeFilePaths].sort();
    const total = paths.length;
    const batchFiles = options?.batchFiles ?? REBUILD_BATCH_FILES;
    const workers = new ParseWorkers(parseLaneCount(total));
    const parseBatch = (start: number) => {
      phases?.enter("parse");
      const batch = parseFilesParallel(
        paths.slice(start, start + batchFiles),
        config,
        workers,
      );
      // An insert that throws leaves this promise without a reader.
      batch.catch(() => {});
      return batch;
    };
    const unreadable: UnreadableFile[] = [];
    reportIndexProgress(config.stateDir, { done: 0, total });
    const side = join(config.stateDir, "side.bin");
    if (PROBE_SIDE === "write") rmSync(side, { force: true });
    if (PROBE_SIDE === "read") {
      phases?.enter("insert");
      for (const results of probeReadSide(side)) {
        db.transaction(() => probeInsertRest(db, results))();
        indexed += results.length;
      }
    } else
      try {
        const parsing: Promise<PackedFile[]>[] = [];
        let nextStart = 0;
        const parseAhead = () => {
          while (parsing.length < MAX_PARSING_BATCHES && nextStart < total) {
            parsing.push(parseBatch(nextStart));
            nextStart += batchFiles;
          }
        };
        parseAhead();
        for (let start = 0; start < total; start += batchFiles) {
          phases?.enter("parse");
          const results = await parsing.shift()!;
          parseAhead();
          phases?.enter("other");
          results.sort((a, b) =>
            a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0,
          );
          parseFailures += countParseFailures(results);
          phases?.addParsed(results);
          phases?.enter("insert");
          if (PROBE_SIDE === "write") probeSplit(results, side);
          if (PROBE_ADD) {
            db.transaction(() => probeInsertRest(db, results))();
            indexed += results.length;
            continue;
          }
          const inserted = db.transaction(() =>
            insertParsedResults(db, results, indexedPaths, context, {
              done: start,
              total,
            }),
          )();
          indexed += inserted.indexed;
          unreadable.push(...inserted.unreadable);
        }
      } finally {
        workers.dispose();
      }
    phases?.enter("other");
    if (indexed < total) dropEdgesToMissingFiles(db);
    warnUnreadableFiles(unreadable);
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

    phases?.enter("parse");
    const parsedResults = await parseFilesParallel(toParse, config);
    phases?.enter("other");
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
    // One that is indexed again is gone from the left-out files, not from disk.
    removedPaths.push(
      ...(options?.leftOut?.gone ?? []).filter(
        (path) => !parsedPaths.has(path),
      ),
    );
    const leftOutAdded = new Set(options?.leftOut?.added);
    const addedPaths = new Set(
      [...parsedPaths].filter((path) => !existingHashes.has(path)),
    );
    const fileSetChanged =
      removedPaths.length > 0 || addedPaths.size > 0 || leftOutAdded.size > 0;
    // Files can come and go without this process noticing: in ignored folders,
    // in `node_modules`, or indexed by another process.
    resolver.refreshModuleResolution();
    for (const path of removedPaths) indexedPaths.delete(path);

    const changedBindingPaths = [
      ...toParse,
      ...readFailed,
      ...(options?.deletedPaths ?? []),
      ...rejectedIndexedPaths,
    ];
    const replacements = new Map<string, FileReplacement>();
    for (const {
      relPath,
      error,
      symbols,
      scopes,
      typeHeritage,
    } of parsedResults) {
      if (error || !existingHashes.has(relPath)) continue;
      replacements.set(
        relPath,
        planReplacement(db, relPath, {
          symbols: symbols ?? [],
          scopes: scopes ?? [],
          bases: typeHeritage ?? [],
        }),
      );
    }
    const comeOrGone = changedBindingPaths.filter(
      (path) => !replacements.has(path),
    );
    const bindingScope = changedBindingPaths.length
      ? createBindingResolveScope(db)
      : undefined;
    const oldBindingPaths = bindingScope?.expand(comeOrGone) ?? [];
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
      for (const { relPath } of parsedResults) {
        const kept = replacements.get(relPath)?.keptIds;
        if (kept === undefined) deleteFileData(db, relPath);
        else {
          clearFileData(
            db,
            relPath,
            kept.filter((id) => id !== undefined),
          );
        }
      }
      phases?.enter("insert");
      const inserted = insertParsedResults(
        db,
        parsedResults,
        indexedPaths,
        context,
        undefined,
        replacements,
      );
      phases?.enter("other");
      indexed += inserted.indexed;
      unreadable.push(...inserted.unreadable);
      return fileSetChanged || isMoved
        ? refreshUnchangedModuleEdges(
            db,
            parsedPaths,
            removedPaths,
            addedPaths,
            indexedPaths,
            leftOutAdded,
            isMoved,
            context,
          )
        : [];
    });

    const refreshedModulePaths = transaction();
    warnUnreadableFiles(unreadable);
    const changedModulePaths = [
      ...changedBindingPaths,
      ...refreshedModulePaths,
    ];
    bindingScope?.refresh(changedModulePaths);
    const changes = [...replacements].map(([path, { compare }]) => ({
      path,
      ...compare(),
    }));
    const filesMoved =
      fileSetChanged ||
      comeOrGone.length > 0 ||
      refreshedModulePaths.length > 0;
    const seenByAll = [...comeOrGone, ...refreshedModulePaths];
    const seenByName = new Map<string, ReadonlySet<string>>();
    const seenByCalls: string[] = [];
    for (const change of changes) {
      const { path, names, movedNames, newNames, typesChanged } = change;
      if (names === "all") {
        seenByAll.push(path);
        continue;
      }
      seenByName.set(path, names);
      if (typesChanged || canHideNames(db, path, movedNames)) {
        seenByCalls.push(path);
      } else if (newNames.size > 0) {
        const modules = [...withBarrels(db, [path])];
        seenByCalls.push(...filesAskingForNames(db, modules, newNames));
      }
    }
    const expand = (paths: readonly string[]): string[] =>
      bindingScope?.expand(paths) ?? [];
    const own = [...changedModulePaths, ...filesImportingNames(db, seenByName)];
    update = {
      parsed: [...parsedPaths],
      bindings: [
        ...new Set([...oldBindingPaths, ...own, ...expand(seenByAll)]),
      ],
      heritage: [
        ...new Set([...own, ...expandHeritageResolveScope(db, seenByAll)]),
      ],
      calls: [...seenByAll, ...seenByCalls],
      callers: seenByCalls.length > 0 ? expand(seenByCalls) : [],
      changed: changedBindingPaths,
      filesMoved,
      cycles: filesMoved || changes.some(({ edgesChanged }) => edgesChanged),
      reExports:
        filesMoved || changes.some(({ movedNames }) => movedNames.size > 0),
      imports:
        filesMoved ||
        changes.some(({ specifiersChanged }) => specifiersChanged),
    };
  }

  if (fullRebuild) {
    phases?.enter("index_create");
    createBaseIndexes(db);
    phases?.enter("other");
    // The caller keeps PRAGMAs OFF through the bindings / cycles / re-exports
    // phase below — those steps insert another N rows per ref (~243k on a
    // 2k-file tree) and FK validation + fsync per row dominated bindings_ms.
    stampSchemaVersion(db);
  }

  setMeta(db, "last_indexed_commit", options?.commit ?? getCurrentCommit(root));
  setMeta(db, "indexed_at", new Date().toISOString());
  const fileCount = db
    .query<{ c: number }>("SELECT COUNT(*) as c FROM files")
    .get()!.c;
  setMeta(db, "file_count", String(fileCount));
  setMeta(db, META_PROJECT_ROOT, root);

  if (!PROBE_ADD) persistFileBarrelFlags(db, update?.parsed);
  if (!PROBE_ADD)
    persistPackages(
      db,
      root,
      update?.changed ?? safeFilePaths,
      update?.filesMoved ?? true,
    );

  if (update === undefined) {
    phases?.enter("bindings");
    if (!PROBE_DROP.has("uses")) rebuildBindings(db);
  } else if (update.bindings.length > 0 && !PROBE_DROP.has("uses")) {
    phases?.enter("bindings");
    persistBindings(db, resolveBindings(db, update.bindings), update.bindings);
  }
  if (update?.cycles !== false && !PROBE_ADD) {
    phases?.enter("module_cycles");
    persistModuleCycles(db);
  }
  if (update?.reExports !== false && !PROBE_ADD) {
    phases?.enter("re_export_chains");
    persistReExportChains(db);
  }

  let callResolveScope: string[] | undefined;
  if (update === undefined) {
    phases?.enter("heritage");
    persistTypeHeritageResolution(db, resolveTypeHeritage(db));
  } else if (update.heritage.length > 0) {
    phases?.enter("heritage");
    const { bindings, heritage, calls, callers } = update;
    persistTypeHeritageResolution(db, resolveTypeHeritage(db, heritage));
    callResolveScope = [
      ...new Set([
        ...heritage,
        ...bindings,
        ...callers,
        ...(calls.length > 0
          ? filesWithCallsThrough(db, [...withBarrels(db, calls)])
          : []),
      ]),
    ];
  }

  if (PROBE_DROP.has("calls")) callResolveScope = [];
  const resolvesAllCalls =
    !PROBE_DROP.has("calls") && (fullRebuild || haveTestGlobalsChanged(db));
  if (resolvesAllCalls || (callResolveScope && callResolveScope.length > 0)) {
    phases?.enter("calls");
    const filePaths =
      resolvesAllCalls || callResolveScope!.length > MAX_CALL_SCOPE_FILES
        ? undefined
        : callResolveScope;
    resolveCalls(db, { filePaths });
  }

  if (fullRebuild) {
    phases?.enter("index_create");
    createResolutionIndexes(db);
    phases?.enter("other");
  }

  // Derived clone pass — recomputed from the token-stream cache on every run
  // while enabled (full or incremental), so recipes never read a half-updated
  // snapshot.
  if (config.clones.enabled) {
    phases?.enter("clones");
    const cloneStats = persistCloneDetection(db, {
      minTokens: config.clones.minTokens,
      mode: config.clones.mode,
    });
    if (!quiet) {
      console.error(
        `[clones] ${cloneStats.groups} groups / ${cloneStats.instances} instances (mode=${config.clones.mode}, min_tokens=${config.clones.minTokens})`,
      );
    }
  }

  const elapsed = Math.round(performance.now() - startTime);
  phases?.enter("stats");
  const stats = quiet ? undefined : fetchTableStats(db);
  phases?.enter("other");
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

  if (stats) {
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
    console.log();
  }

  return {
    indexed,
    skipped,
    elapsedMs: elapsed,
    fullRebuild,
    stats,
    importsChanged: update?.imports !== false,
  };
}

/**
 * External: SQLite allows 32,766 bound parameters; these queries bind one
 * per file, so stay well below.
 */
const MAX_CALL_SCOPE_FILES = 10_000;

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
  phases?: PhaseRecorder,
) {
  const startTime = performance.now();
  createSchema(db);

  const existingPaths = new Set(getAllFileHashes(db).keys());
  const targets = new Set(targetFiles);
  const folded = new Set(targetFiles.map(foldPath));
  const respelled =
    createDiskSpelling(context.config.root) === undefined
      ? []
      : [...existingPaths].filter(
          (path) => !targets.has(path) && folded.has(foldPath(path)),
        );
  for (const path of respelled) existingPaths.delete(path);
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
    { quiet, phases, deletedPaths: respelled },
    context,
  );
}

/**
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
    isMeasured?: boolean;
    changedFiles?: Set<string> | undefined;
    recipeActions?: readonly RecipeAction[] | undefined;
    bindValues?: QueryBindValue[] | undefined;
    recipeId?: string | null | undefined;
    root?: string | undefined;
    adHoc?: boolean;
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
      const found = countFindings(rows, getQueryRecipeGroup(opts?.recipeId));
      const count = opts?.isMeasured === false ? null : found.count;
      const words = count === null ? "not measured" : (found.counted ?? count);
      console.log(json ? JSON.stringify({ count }) : `count: ${words}`);
    } else if (json) {
      console.log(JSON.stringify(rows));
      for (const line of stderrNotes(answerActions(rows, recipeActions))) {
        console.error(line);
      }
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

/**
 * Sets `PRAGMA query_only = 1` so DML/DDL slipping through programmatic `Codemap.query`,
 * `codemap apply` recipe SQL, the `cmd-query` paths, or `test:golden` errors at SQLite instead of mutating.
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
    // Its transactions take a write lock, which a read can't.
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
    if (err instanceof Error && enriched === message) throw err;
    throw new Error(enriched);
  } finally {
    closeDb(db, { readonly: true });
  }
}
