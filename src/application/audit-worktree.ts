import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";

import { SCHEMA_VERSION } from "../db";
import { isEphemeralMode } from "../runtime";
import { isProcessAlive } from "./session-lifecycle";

export function gitSpawnEnv(): NodeJS.ProcessEnv {
  const e: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith("GIT_")) continue;
    e[k] = v;
  }
  e.LC_ALL = "C";
  e.LANG = "C";
  return e;
}

const CACHE_DIR_NAME = ".codemap/audit-cache";
const MAX_CACHE_ENTRIES = 5;
const MAX_CACHE_BYTES = 500 * 1024 * 1024;

export interface WorktreeCacheOpts {
  projectRoot: string;
}

function cacheEntryPath(sha: string, opts: WorktreeCacheOpts): string {
  const segments = projectPrefixSegments(opts.projectRoot);
  const suffix =
    segments.length === 0
      ? ""
      : `-${createHash("sha256").update(segments.join("/")).digest("hex").slice(0, 16)}`;
  return join(
    opts.projectRoot,
    CACHE_DIR_NAME,
    `v${SCHEMA_VERSION}-${sha}${suffix}`,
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
    env: gitSpawnEnv(),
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
      env: gitSpawnEnv(),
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
    env: gitSpawnEnv(),
  });
  if (result.status !== 0) {
    return {
      code: "ref-unresolved",
      error: `--base: cannot find a merge base for "${ref}" and HEAD.${shallowHistoryHint(projectRoot)}`,
    };
  }
  return { sha: result.stdout.toString().trim() };
}

function findGitTop(projectRoot: string): string | undefined {
  for (let dir = projectRoot; ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return dir;
    if (dirname(dir) === dir) return undefined;
  }
}

export function isGitRepo(projectRoot: string): boolean {
  return findGitTop(projectRoot) !== undefined;
}

function projectPrefixSegments(projectRoot: string): string[] {
  const top = findGitTop(projectRoot);
  if (top === undefined || top === projectRoot) return [];
  return relative(top, projectRoot)
    .split(/[\\/]/)
    .filter((segment) => segment !== "" && segment !== ".");
}

const CACHE_ENTRY_DB_REL = ".codemap/index.db";

export function worktreeDatabasePath(worktreePath: string): string {
  return join(worktreePath, CACHE_ENTRY_DB_REL);
}

export function lookupCacheEntry(
  sha: string,
  opts: WorktreeCacheOpts,
): PopulatedCacheEntry | undefined {
  const worktreePath = join(
    cacheEntryPath(sha, opts),
    ...projectPrefixSegments(opts.projectRoot),
  );
  const dbPath = worktreeDatabasePath(worktreePath);
  if (!existsSync(dbPath)) return undefined;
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
  use: (entry: PopulatedCacheEntry) => T,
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
 * Populate a cache entry atomically: per-pid temp dir → `git archive | tar -x`
 * → caller's `reindex` builds the DB → POSIX `rename` to the final slot.
 */
async function populateWorktreeAndUse<T>(
  opts: PopulateOpts,
  use: (entry: PopulatedCacheEntry) => T,
): Promise<T | WorktreeError> {
  if (isEphemeralMode()) return ephemeralCacheRefusal();
  const cacheRoot = join(opts.projectRoot, CACHE_DIR_NAME);
  mkdirSync(cacheRoot, { recursive: true });

  // randomUUID() suffix on top of (sha, pid, ms) — defensive against
  // cross-process races where two `codemap audit --base` invocations share
  // the same sha and start within the same millisecond.
  const tmpName = `.tmp.${opts.sha}.${process.pid}.${Date.now()}.${randomUUID()}`;
  const tmpPath = join(cacheRoot, tmpName);
  const finalPath = cacheEntryPath(opts.sha, opts);

  const segments = projectPrefixSegments(opts.projectRoot);
  let cleanup = true;
  try {
    mkdirSync(tmpPath, { recursive: true });
    const extracted = extractArchive(opts, segments, tmpPath);
    if (extracted !== null) return extracted;

    const reindexPath = join(tmpPath, ...segments);
    if (existsSync(reindexPath) && !statSync(reindexPath).isDirectory()) {
      rmSync(reindexPath, { force: true });
    }
    mkdirSync(reindexPath, { recursive: true });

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

    try {
      renameSync(tmpPath, finalPath);
      cleanup = false;
    } catch {
      const winner = lookupCacheEntry(opts.sha, opts);
      if (winner !== undefined) return use(winner);
      return {
        code: "worktree-add-failed",
        error: `codemap audit: cache rename failed for sha ${opts.sha} and no existing entry found.`,
      };
    }
  } finally {
    if (cleanup && existsSync(tmpPath)) {
      removeWorktree(tmpPath);
    }
  }

  evictIfOverLimits(opts.projectRoot, finalPath);

  const worktreePath = join(finalPath, ...segments);
  return use({
    worktreePath,
    dbPath: worktreeDatabasePath(worktreePath),
    sha: opts.sha,
    indexedAt: Date.now(),
  });
}

function extractArchive(
  opts: PopulateOpts,
  segments: string[],
  tmpPath: string,
): WorktreeError | null {
  // `spawnSync`'s default `maxBuffer` (1 MiB) silently truncates real-sized
  // monorepo tarballs; 1 GiB is the working cap.
  const maxBuffer = 1024 * 1024 * 1024;
  const archiveError = (stderr: string): WorktreeError => ({
    // `worktree-add-failed` code retained for API stability — external
    // consumers discriminate on `code`, not the underlying primitive.
    code: "worktree-add-failed",
    error: `codemap audit: git archive failed for sha ${opts.sha}${
      stderr ? ` (${stderr})` : ""
    }.`,
  });
  const archiveCwd =
    segments.length === 0
      ? opts.projectRoot
      : (findGitTop(opts.projectRoot) ?? opts.projectRoot);
  const runArchive = (args: string[]) =>
    spawnSync("git", args, {
      cwd: archiveCwd,
      env: gitSpawnEnv(),
      maxBuffer,
    });
  const extract = (stdout: Buffer): WorktreeError | null => {
    const result = spawnSync("tar", ["-xf", "-"], {
      cwd: tmpPath,
      input: stdout,
    });
    if (result.status === 0) return null;
    const stderr = result.stderr.toString().trim();
    return {
      code: "worktree-add-failed",
      error: `codemap audit: tar extract failed for sha ${opts.sha}${
        stderr ? ` (${stderr})` : ""
      }.`,
    };
  };

  if (segments.length === 0) {
    const archive = runArchive(["archive", "--format=tar", opts.sha]);
    if (archive.status !== 0) {
      return archiveError(archive.stderr.toString().trim());
    }
    return extract(archive.stdout);
  }

  const literal = `:(top,literal)${segments.join("/")}`;
  const probe = spawnSync("git", ["ls-tree", opts.sha, "--", literal], {
    cwd: archiveCwd,
    env: gitSpawnEnv(),
  });
  if (probe.status !== 0) {
    return archiveError(probe.stderr.toString().trim());
  }
  if (probe.stdout.toString().trim() === "") return null;

  let archive = runArchive([
    "archive",
    "--format=tar",
    opts.sha,
    "--",
    literal,
    ":(glob)**/*.json",
  ]);
  if (archive.status !== 0) {
    archive = runArchive(["archive", "--format=tar", opts.sha, "--", literal]);
  }
  if (archive.status !== 0) {
    return archiveError(archive.stderr.toString().trim());
  }
  return extract(archive.stdout);
}

function removeWorktree(worktreePath: string): void {
  if (existsSync(worktreePath)) {
    try {
      rmSync(worktreePath, { recursive: true, force: true });
    } catch {}
  }
}

interface CacheEntryInfo {
  sha: string;
  path: string;
  mtimeMs: number;
  sizeBytes: number;
}

function evictIfOverLimits(projectRoot: string, protectPath?: string): void {
  const cacheRoot = join(projectRoot, CACHE_DIR_NAME);
  if (!existsSync(cacheRoot)) return;

  const now = Date.now();
  const entries: CacheEntryInfo[] = [];
  for (const name of readdirSync(cacheRoot)) {
    const path = join(cacheRoot, name);
    if (path === protectPath) continue;
    let stat;
    try {
      stat = statSync(path);
    } catch {
      continue;
    }
    if (!stat.isDirectory()) continue;
    if (name.startsWith(".tmp.")) {
      const pid = Number(name.split(".")[3]);
      const isStopped = Number.isInteger(pid) && !isProcessAlive(pid);
      if (isStopped || now - stat.mtimeMs > 10 * 60 * 1000) {
        removeWorktree(path);
      }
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
    removeWorktree(victim.path);
    totalBytes -= victim.sizeBytes;
    count -= 1;
  }
}

function dirSizeBytes(path: string): number {
  let total = 0;
  const stack: string[] = [path];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const full = join(cur, e.name);
      if (e.isDirectory()) {
        stack.push(full);
      } else {
        try {
          total += statSync(full).size;
        } catch {}
      }
    }
  }
  return total;
}

export function _wipeCacheForTests(projectRoot: string): void {
  const cacheRoot = join(projectRoot, CACHE_DIR_NAME);
  if (!existsSync(cacheRoot)) return;
  for (const name of readdirSync(cacheRoot)) {
    removeWorktree(join(cacheRoot, name));
  }
}
