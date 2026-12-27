import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { join } from "node:path";

import { SCHEMA_VERSION } from "../db";
import { gitSpawnEnv } from "../git-env";
import { findGitTop, projectRepoPrefix } from "../repo-paths";
import { isEphemeralMode } from "../runtime";
import {
  materializeMirrors,
  readEntries,
  scanSnapshot,
  mirrorStampForLevels,
  mirrorStampMatches,
  planMirrorLevels,
  projectPrefixSegments,
  writeMirrorStamp,
} from "./audit-mirrors";
import { extractCommitFiles } from "./audit-snapshot";
import { isProcessAlive } from "./session-lifecycle";

const CACHE_DIR_NAME = ".codemap/audit-cache";
const MAX_CACHE_ENTRIES = 5;
const MAX_CACHE_BYTES = 500 * 1024 * 1024;

export function auditCacheDir(projectRoot: string): string {
  return join(projectRoot, CACHE_DIR_NAME);
}

export interface WorktreeCacheOpts {
  projectRoot: string;
  settings?: string;
}

function entryNamePrefix(): string {
  return `v${SCHEMA_VERSION}.3-`;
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
    auditCacheDir(opts.projectRoot),
    `${entryNamePrefix()}${sha}${suffix}`,
  );
}

export interface PopulatedCacheEntry {
  worktreePath: string;
  dbPath: string;
  sha: string;
  indexedAt: number;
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
      error: "codemap audit: --base requires a git repository.",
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
      error: `codemap audit: --base: cannot resolve "${ref}" to a commit${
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
  return {
    worktreePath,
    dbPath,
    sha,
    indexedAt: statSync(dbPath).mtimeMs,
  };
}

export interface PopulateOpts extends WorktreeCacheOpts {
  sha: string;
  reindex: (worktreePath: string, commit: string) => Promise<void>;
}

function ephemeralCacheRefusal(): WorktreeError {
  return {
    code: "ephemeral-refused",
    error:
      "codemap: ephemeral mode writes no audit cache under <state-dir>/, so it has no --base path; run without ephemeral.",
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
  const cacheRoot = auditCacheDir(opts.projectRoot);
  mkdirSync(cacheRoot, { recursive: true });

  // randomUUID() suffix on top of (sha, pid, ms) — defensive against
  // cross-process races where two `codemap audit --base` invocations share
  // the same sha and start within the same millisecond.
  const tmpName = `.tmp.${opts.sha}.${process.pid}.${Date.now()}.${randomUUID()}`;
  const tmpPath = join(cacheRoot, tmpName);
  const indexPath = `${tmpPath}.index`;
  const finalPath = cacheEntryPath(opts.sha, opts);

  const segments = projectPrefixSegments(opts.projectRoot);
  let cleanup = true;
  try {
    mkdirSync(tmpPath, { recursive: true });
    const top = findGitTop(opts.projectRoot) ?? opts.projectRoot;
    const extractError = extractCommitFiles({
      gitTop: top,
      sha: opts.sha,
      prefixSegments: segments,
      withJsonOutsidePrefix: true,
      destRoot: tmpPath,
      indexPath,
    });
    if (extractError !== null) {
      // `worktree-add-failed` code retained for API stability — external
      // consumers discriminate on `code`, not the underlying primitive.
      return { code: "worktree-add-failed", error: extractError };
    }

    const reindexPath = join(tmpPath, ...segments);
    if (existsSync(reindexPath) && !statSync(reindexPath).isDirectory()) {
      rmSync(reindexPath, { force: true });
    }
    mkdirSync(reindexPath, { recursive: true });

    const scan = scanSnapshot(tmpPath, opts.projectRoot);
    const levels = planMirrorLevels(top, scan.levelSegments);
    const stamp = mirrorStampForLevels(scan.levelSegments, levels);
    const mirrorError = materializeMirrors(
      tmpPath,
      top,
      levels,
      scan.manifestIndex,
    );
    if (mirrorError !== null) {
      return { code: "worktree-add-failed", error: mirrorError };
    }

    try {
      await opts.reindex(reindexPath, opts.sha);
    } catch (err) {
      return {
        code: "reindex-failed",
        error: `codemap audit: reindex failed on audit-cache extract (${
          err instanceof Error ? err.message : String(err)
        }).`,
      };
    }

    writeMirrorStamp(tmpPath, scan.levelSegments, stamp);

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
          error: `codemap audit: cache rename failed for sha ${opts.sha} and no existing entry found.`,
        };
      }
    }
  } finally {
    if (cleanup) removeTreeBestEffort(tmpPath);
    removeTreeBestEffort(indexPath);
    removeTreeBestEffort(`${indexPath}.lock`);
  }

  tidyAuditCache(opts.projectRoot, finalPath);

  const worktreePath = join(finalPath, ...segments);
  return use({
    worktreePath,
    dbPath: worktreeDatabasePath(worktreePath),
    sha: opts.sha,
    indexedAt: Date.now(),
  });
}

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

export function tidyAuditCache(
  projectRoot: string,
  protectPath?: string,
): void {
  const cacheRoot = auditCacheDir(projectRoot);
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
  const cacheRoot = auditCacheDir(projectRoot);
  if (!existsSync(cacheRoot)) return;
  for (const name of readdirSync(cacheRoot)) {
    removeTreeBestEffort(join(cacheRoot, name));
  }
}
