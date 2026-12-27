import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, posix } from "node:path";

import type { CodemapUserConfig } from "../config";
import { SCHEMA_VERSION } from "../db";
import { gitSpawnEnv } from "../git-env";
import type { PathRemap } from "../path-containment";
import { isProcessAlive } from "../process-alive";
import { findGitTop, projectRepoPrefix } from "../repo-paths";
import { isEphemeralMode } from "../runtime";
import { createBaseFiles, filesByProjectPath } from "./base-files";
import {
  materializeMirrors,
  mirrorRemaps,
  readEntries,
  scanSnapshot,
  mirrorStampForLevels,
  mirrorStampMatches,
  planMirrorLevels,
  projectPrefixSegments,
  writeMirrorStamp,
} from "./base-mirrors";
import {
  createFolderMaker,
  readCommit,
  writeCommitFiles,
  writeEmptyFiles,
} from "./commit-files";
import { count, namePaths } from "./name-paths";

const CACHE_DIR_NAME = ".codemap/audit-cache";
const MAX_CACHE_ENTRIES = 5;
const MAX_CACHE_BYTES = 500 * 1024 * 1024;

export function baseCacheDir(projectRoot: string): string {
  return join(projectRoot, CACHE_DIR_NAME);
}

export interface WorktreeCacheOpts {
  projectRoot: string;
  settings?: string;
}

function entryNamePrefix(): string {
  return `v${SCHEMA_VERSION}.4-`;
}

function cacheEntryPath(sha: string, opts: WorktreeCacheOpts): string {
  const identity = [projectRepoPrefix(opts.projectRoot), opts.settings]
    .filter(Boolean)
    .join("\0");
  const suffix =
    identity === ""
      ? ""
      : `-${createHash("sha256").update(identity).digest("hex").slice(0, 16)}`;
  return join(
    baseCacheDir(opts.projectRoot),
    `${entryNamePrefix()}${sha}${suffix}`,
  );
}

export interface PopulatedCacheEntry {
  worktreePath: string;
  dbPath: string;
  sha: string;
  indexedAt: number;
  unwritten: string[];
}

export type WorktreeError =
  | { error: string; code: "not-git-repo" }
  | { error: string; code: "ref-unresolved" }
  | { error: string; code: "worktree-add-failed" }
  | { error: string; code: "reindex-failed" }
  | { error: string; code: "ephemeral-refused" };

function shallowHistoryHint(projectRoot: string): string {
  const shallow = spawnSync("git", ["rev-parse", "--is-shallow-repository"], {
    cwd: projectRoot,
    encoding: "utf8",
    env: gitSpawnEnv(projectRoot),
  });
  return shallow.status === 0 && shallow.stdout.trim() === "true"
    ? " This clone has shallow history, so older refs may be missing; fetch the rest with `git fetch --unshallow`, then retry."
    : "";
}

export function resolveSha(
  ref: string,
  projectRoot: string,
): { sha: string } | WorktreeError {
  if (!isGitRepo(projectRoot)) {
    return {
      code: "not-git-repo",
      error: "--base requires a git repository.",
    };
  }
  const out = spawnSync(
    "git",
    ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`],
    {
      cwd: projectRoot,
      env: gitSpawnEnv(projectRoot),
    },
  );
  if (out.status !== 0) {
    const stderr = out.stderr.toString().trim();
    const shallowHint = shallowHistoryHint(projectRoot);
    return {
      code: "ref-unresolved",
      error: `--base: cannot resolve "${ref}" to a commit${
        stderr ? ` (${stderr})` : ""
      }.${shallowHint}`,
    };
  }
  return { sha: out.stdout.toString().trim() };
}

export function resolveMergeBase(
  ref: string,
  projectRoot: string,
): { sha: string } | WorktreeError {
  const resolved = resolveSha(ref, projectRoot);
  if ("error" in resolved) return resolved;
  const result = spawnSync("git", ["merge-base", resolved.sha, "HEAD"], {
    cwd: projectRoot,
    env: gitSpawnEnv(projectRoot),
  });
  if (result.status !== 0) {
    return {
      code: "ref-unresolved",
      error: `--base: cannot find a merge base for "${ref}" and HEAD.${shallowHistoryHint(projectRoot)}`,
    };
  }
  return { sha: result.stdout.toString().trim() };
}

export function isGitRepo(projectRoot: string): boolean {
  return findGitTop(projectRoot) !== undefined;
}

export function worktreeDatabasePath(worktreePath: string): string {
  return join(worktreePath, ".codemap/index.db");
}

export function lookupCacheEntry(
  sha: string,
  opts: WorktreeCacheOpts,
): PopulatedCacheEntry | undefined {
  const entryRoot = cacheEntryPath(sha, opts);
  const worktreePath = join(
    entryRoot,
    ...projectPrefixSegments(opts.projectRoot),
  );
  const dbPath = worktreeDatabasePath(worktreePath);
  if (!existsSync(dbPath)) return undefined;
  if (!mirrorStampMatches(entryRoot, opts.projectRoot)) return undefined;
  const unwritten = readUnwritten(entryRoot);
  const stillForbidden = writeEmptyFiles(
    unwritten.map((path) => ({ path })),
    worktreePath,
  );
  if (stillForbidden.length < unwritten.length) return undefined;
  return {
    worktreePath,
    dbPath,
    sha,
    indexedAt: statSync(dbPath).mtimeMs,
    unwritten,
  };
}

const UNWRITTEN_REL = join(".codemap", "unwritten.json");

function readUnwritten(entryRoot: string): string[] {
  const file = join(entryRoot, UNWRITTEN_REL);
  return existsSync(file)
    ? (JSON.parse(readFileSync(file, "utf8")) as string[])
    : [];
}

export function warnUnwrittenFiles(paths: readonly string[]): void {
  if (paths.length === 0) return;
  console.error(
    `Warning: the system doesn't allow writing ${count(paths.length, "file")} of the base commit, so the comparison leaves ${paths.length === 1 ? "it" : "them"} out: ${namePaths(paths)}. A sandbox can forbid that.`,
  );
}

export interface PopulateOpts extends WorktreeCacheOpts {
  sha: string;
  userConfig?: CodemapUserConfig | undefined;
  withAllFiles?: boolean | undefined;
  reindex: (
    worktreePath: string,
    commit: string,
    remapPrefixes: readonly PathRemap[],
  ) => Promise<void>;
}

function ephemeralCacheRefusal(): WorktreeError {
  return {
    code: "ephemeral-refused",
    error:
      "ephemeral mode writes no base index under <state-dir>/, so it has no --base path; run without ephemeral.",
  };
}

export async function withWorktreeSnapshot<T>(
  opts: PopulateOpts,
  use: (entry: PopulatedCacheEntry) => T | Promise<T>,
): Promise<T | WorktreeError> {
  if (isEphemeralMode()) return ephemeralCacheRefusal();
  const hit = lookupCacheEntry(opts.sha, opts);
  return hit === undefined ? populateWorktreeAndUse(opts, use) : use(hit);
}

export function populateWorktree(
  opts: PopulateOpts,
): Promise<PopulatedCacheEntry | WorktreeError> {
  return populateWorktreeAndUse(opts, (entry) => entry);
}

/**
 * Populate a cache entry atomically: per-pid temp dir → caller's `reindex`
 * builds the DB → POSIX `rename` to the final slot.
 */
async function populateWorktreeAndUse<T>(
  opts: PopulateOpts,
  use: (entry: PopulatedCacheEntry) => T | Promise<T>,
): Promise<T | WorktreeError> {
  if (isEphemeralMode()) return ephemeralCacheRefusal();
  const cacheRoot = baseCacheDir(opts.projectRoot);
  mkdirSync(cacheRoot, { recursive: true });

  const tmpPath = join(cacheRoot, temporaryName(opts.sha));
  const finalPath = cacheEntryPath(opts.sha, opts);

  const segments = projectPrefixSegments(opts.projectRoot);
  let cleanup = true;
  let written: ReturnType<typeof writeSnapshot>;
  const reindexPath = join(tmpPath, ...segments);
  try {
    try {
      written = writeSnapshot(opts, tmpPath, reindexPath);
    } catch (error) {
      // `worktree-add-failed` code retained for API stability — external
      // consumers discriminate on `code`, not the underlying primitive.
      return {
        code: "worktree-add-failed",
        error: error instanceof Error ? error.message : String(error),
      };
    }

    try {
      await opts.reindex(reindexPath, opts.sha, written.remapPrefixes);
    } catch (err) {
      return {
        code: "reindex-failed",
        error: `indexing the base commit failed (${
          err instanceof Error ? err.message : String(err)
        }).`,
      };
    }

    writeMirrorStamp(tmpPath, written.levelSegments, written.stamp);
    if (written.unwritten.length > 0) {
      writeFileSync(
        join(tmpPath, UNWRITTEN_REL),
        JSON.stringify(written.unwritten),
      );
    } else if (opts.withAllFiles) {
      writeFileSync(join(reindexPath, WHOLE_COMMIT_REL), "");
    }

    try {
      renameSync(tmpPath, finalPath);
      cleanup = false;
    } catch {
      const winner = lookupCacheEntry(opts.sha, opts);
      if (winner !== undefined) return use(winner);
      try {
        removeTreeBestEffort(finalPath);
        renameSync(tmpPath, finalPath);
        cleanup = false;
      } catch {
        return {
          code: "worktree-add-failed",
          error: `cache rename failed for sha ${opts.sha} and no existing entry found.`,
        };
      }
    }
  } finally {
    if (cleanup) removeTreeBestEffort(tmpPath);
  }

  tidyBaseCache(opts.projectRoot, finalPath);

  const worktreePath = join(finalPath, ...segments);
  return use({
    worktreePath,
    dbPath: worktreeDatabasePath(worktreePath),
    sha: opts.sha,
    indexedAt: Date.now(),
    unwritten: written.unwritten,
  });
}

function writeSnapshot(
  { projectRoot, sha, userConfig, withAllFiles }: PopulateOpts,
  destRoot: string,
  destProject: string,
) {
  mkdirSync(destRoot, { recursive: true });
  const top = findGitTop(projectRoot) ?? projectRoot;
  const files = createBaseFiles({
    commit: readCommit(top, sha),
    projectFolder: projectRepoPrefix(projectRoot),
    destRoot,
    userConfig,
    withAllFiles,
  });
  files.writeKnownFiles();
  if (existsSync(destProject) && !statSync(destProject).isDirectory()) {
    rmSync(destProject, { force: true });
  }
  mkdirSync(destProject, { recursive: true });

  const { levelSegments, manifestIndex } = scanSnapshot(destRoot, projectRoot);
  const levels = planMirrorLevels(top, levelSegments);
  const stamp = mirrorStampForLevels(levelSegments, levels);
  const mirrorError = materializeMirrors(destRoot, top, levels, manifestIndex);
  if (mirrorError !== null) throw new Error(mirrorError);
  const remapPrefixes = mirrorRemaps(top, destRoot, levelSegments);
  files.writeFilesNamedByOthers(remapPrefixes);
  return {
    levelSegments,
    stamp,
    remapPrefixes,
    unwritten: files.forbiddenPaths(),
  };
}

const WHOLE_COMMIT_REL = join(".codemap", "whole-commit");

export function writeWholeCommit({
  projectRoot,
  sha,
  baseRoot,
}: {
  projectRoot: string;
  sha: string;
  baseRoot: string;
}): { paths: string[]; unwritten: string[] } {
  const top = findGitTop(projectRoot) ?? projectRoot;
  const commit = readCommit(top, sha);
  const own = filesByProjectPath(commit, projectRepoPrefix(projectRoot));
  const paths = [...own.keys()];
  const marker = join(baseRoot, WHOLE_COMMIT_REL);
  if (existsSync(marker)) return { paths, unwritten: [] };

  const tmpPath = join(baseCacheDir(projectRoot), temporaryName(sha));
  const missing = [...own].filter(([path]) => {
    const stat = lstatSync(join(baseRoot, path), { throwIfNoEntry: false });
    return stat === undefined || (stat.isFile() && stat.size === 0);
  });
  mkdirSync(tmpPath);
  try {
    const unwritten = new Set(
      writeCommitFiles(
        commit,
        missing.map(([, file]) => file),
        tmpPath,
      ),
    );
    const makeFolder = createFolderMaker(baseRoot);
    for (const [path, file] of missing) {
      const source = join(tmpPath, file.path);
      const isWritten = lstatSync(source, { throwIfNoEntry: false });
      if (isWritten && makeFolder(posix.dirname(path))) {
        renameSync(source, join(baseRoot, path));
      }
    }
    if (unwritten.size === 0) writeFileSync(marker, "");
    return {
      paths,
      unwritten: missing
        .filter(([, file]) => unwritten.has(file))
        .map(([path]) => path),
    };
  } finally {
    removeTreeBestEffort(tmpPath);
  }
}

const temporaryName = (sha: string): string =>
  `.tmp.${sha}.${process.pid}.${Date.now()}.${randomUUID()}`;

function removeTreeBestEffort(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {}
}

function statOrUndefined(path: string): Stats | undefined {
  try {
    return statSync(path);
  } catch {
    return undefined;
  }
}

function fileSize(path: string): number {
  try {
    return lstatSync(path).size;
  } catch {
    return 0;
  }
}

interface CacheEntryInfo {
  sha: string;
  path: string;
  mtimeMs: number;
  sizeBytes: number;
}

export function tidyBaseCache(projectRoot: string, protectPath?: string): void {
  const cacheRoot = baseCacheDir(projectRoot);
  if (!existsSync(cacheRoot)) return;

  const now = Date.now();
  const entries: CacheEntryInfo[] = [];
  for (const name of readdirSync(cacheRoot)) {
    const path = join(cacheRoot, name);
    if (path === protectPath) continue;
    const stat = statOrUndefined(path);
    if (stat === undefined) continue;
    if (name.startsWith(".tmp.")) {
      const pid = Number(name.split(".")[3]);
      const isStopped = Number.isInteger(pid) && !isProcessAlive(pid);
      if (isStopped || now - stat.mtimeMs > 10 * 60 * 1000) {
        removeTreeBestEffort(path);
      }
      continue;
    }
    if (!stat.isDirectory()) continue;
    if (/^v\d+(\.\d+)?-/.test(name) && !name.startsWith(entryNamePrefix())) {
      removeTreeBestEffort(path);
      continue;
    }
    entries.push({
      sha: name,
      path,
      mtimeMs: stat.mtimeMs,
      sizeBytes: dirSizeBytes(path),
    });
  }

  entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
  let totalBytes = entries.reduce((sum, e) => sum + e.sizeBytes, 0);
  let count = entries.length;
  while (
    (count > MAX_CACHE_ENTRIES || totalBytes > MAX_CACHE_BYTES) &&
    entries.length > 0
  ) {
    const victim = entries.pop();
    if (!victim) break;
    removeTreeBestEffort(victim.path);
    totalBytes -= victim.sizeBytes;
    count -= 1;
  }
}

function dirSizeBytes(path: string): number {
  let total = 0;
  const stack: string[] = [path];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    const entries = readEntries(cur);
    if (entries === undefined) continue;
    for (const e of entries) {
      const full = join(cur, e.name);
      if (e.isDirectory()) {
        stack.push(full);
      } else {
        total += fileSize(full);
      }
    }
  }
  return total;
}

export function _wipeCacheForTests(projectRoot: string): void {
  const cacheRoot = baseCacheDir(projectRoot);
  if (!existsSync(cacheRoot)) return;
  for (const name of readdirSync(cacheRoot)) {
    removeTreeBestEffort(join(cacheRoot, name));
  }
}
