import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";

import { SCHEMA_VERSION } from "../db";
import { canonicalFsPath } from "../path-containment";
import type { PathRemap } from "../path-containment";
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

function entryNamePrefix(): string {
  return `v${SCHEMA_VERSION}.3-`;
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

interface MirrorEntry {
  name: string;
  linkTarget: string;
}

interface MirrorLevel {
  segments: string[];
  entries: MirrorEntry[];
}

function mirrorEntry(
  absPath: string,
  name: string,
  isLink: boolean,
): MirrorEntry {
  let linkTarget = "";
  if (isLink) {
    try {
      linkTarget = readlinkSync(absPath).split("\\").join("/");
    } catch {}
  }
  return { name, linkTarget };
}

function chainLevelSegments(segments: string[]): string[][] {
  const levels: string[][] = [];
  for (let depth = 0; depth <= segments.length; depth++) {
    levels.push(segments.slice(0, depth));
  }
  return levels;
}

function packageFolderSegments(rootDir: string): string[][] {
  const folders: string[][] = [];
  const stack: Array<[string, string[]]> = [[rootDir, []]];
  while (stack.length > 0) {
    const [dir, rel] = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    let hasManifest = false;
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === ".codemap") {
          continue;
        }
        stack.push([join(dir, entry.name), [...rel, entry.name]]);
      } else if (
        entry.isFile() &&
        (entry.name === "package.json" || entry.name === "tsconfig.json")
      ) {
        hasManifest = true;
      }
    }
    if (hasManifest) folders.push(rel);
  }
  return folders;
}

function allMirrorLevelSegments(
  extractRoot: string,
  projectRoot: string,
): string[][] {
  const byKey = new Map<string, string[]>();
  const add = (segments: string[]) => byKey.set(segments.join("/"), segments);
  for (const segments of chainLevelSegments(
    projectPrefixSegments(projectRoot),
  )) {
    add(segments);
  }
  for (const segments of packageFolderSegments(extractRoot)) {
    add(segments);
  }
  return [...byKey.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, segments]) => segments);
}

function mirrorLevels(top: string, levelSegsList: string[][]): MirrorLevel[] {
  const levels: MirrorLevel[] = [];
  const byName = (a: { name: string }, b: { name: string }) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  for (const levelSegments of levelSegsList) {
    const modulesDir = join(top, ...levelSegments, "node_modules");
    let dirents;
    try {
      dirents = readdirSync(modulesDir, { withFileTypes: true });
    } catch {
      continue;
    }
    const level: MirrorLevel = { segments: levelSegments, entries: [] };
    for (const dirent of [...dirents].sort(byName)) {
      const name = dirent.name;
      if (name.startsWith(".")) continue;
      if (name.startsWith("@")) {
        let sub;
        try {
          sub = readdirSync(join(modulesDir, name), {
            withFileTypes: true,
          });
        } catch {
          continue;
        }
        for (const subDirent of [...sub].sort(byName)) {
          if (subDirent.name.startsWith(".")) continue;
          level.entries.push(
            mirrorEntry(
              join(modulesDir, name, subDirent.name),
              `${name}/${subDirent.name}`,
              subDirent.isSymbolicLink(),
            ),
          );
        }
      } else {
        level.entries.push(
          mirrorEntry(join(modulesDir, name), name, dirent.isSymbolicLink()),
        );
      }
    }
    levels.push(level);
  }
  return levels;
}

function mirrorStampForLevels(
  projectRoot: string,
  levelSegsList: string[][],
): string {
  const top = findGitTop(projectRoot);
  if (top === undefined) return "none";
  const levels = mirrorLevels(top, levelSegsList);
  const signature = [
    levelSegsList.map((segments) => segments.join("/")),
    levels.map((level) => [
      level.segments.join("/"),
      level.entries.map((entry) => [entry.name, entry.linkTarget]),
    ]),
  ];
  return createHash("sha256")
    .update(JSON.stringify(signature))
    .digest("hex")
    .slice(0, 16);
}

const MIRROR_STAMP_REL = join(".codemap", "audit-links.json");

function writeMirrorStamp(
  entryRoot: string,
  levelSegsList: string[][],
  stamp: string,
): void {
  try {
    const path = join(entryRoot, MIRROR_STAMP_REL);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(
      path,
      JSON.stringify({
        levels: levelSegsList.map((segments) => segments.join("/")),
        stamp,
      }),
    );
  } catch {}
}

function mirrorStampMatches(entryRoot: string, projectRoot: string): boolean {
  try {
    const parsed = JSON.parse(
      readFileSync(join(entryRoot, MIRROR_STAMP_REL), "utf8"),
    ) as { levels?: unknown; stamp?: unknown };
    if (!Array.isArray(parsed.levels) || typeof parsed.stamp !== "string") {
      return false;
    }
    const levelSegsList: string[][] = [];
    for (const level of parsed.levels) {
      if (typeof level !== "string") return false;
      levelSegsList.push(level === "" ? [] : level.split("/"));
    }
    return parsed.stamp === mirrorStampForLevels(projectRoot, levelSegsList);
  } catch {
    return false;
  }
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return (
    rel !== "" &&
    rel !== ".." &&
    !rel.startsWith(`..${sep}`) &&
    !isAbsolute(rel)
  );
}

function makeLink(target: string, dest: string): void {
  symlinkSync(target, dest, process.platform === "win32" ? "junction" : "dir");
}

function extractManifestIndex(extractRoot: string): Map<string, string> {
  const byName = new Map<string, string | undefined>();
  const stack: Array<[string, string]> = [[extractRoot, ""]];
  while (stack.length > 0) {
    const [dir, rel] = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const entryRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === ".codemap") {
          continue;
        }
        stack.push([join(dir, entry.name), entryRel]);
      } else if (entry.name === "package.json") {
        try {
          const parsed = JSON.parse(
            readFileSync(join(dir, entry.name), "utf8"),
          ) as { name?: unknown };
          if (typeof parsed.name === "string" && parsed.name !== "") {
            const seen = byName.get(parsed.name);
            const relDir = rel;
            byName.set(
              parsed.name,
              seen === undefined || seen === relDir ? relDir : undefined,
            );
          }
        } catch {}
      }
    }
  }
  const index = new Map<string, string>();
  for (const [name, relDir] of byName) {
    if (relDir !== undefined) index.set(name, relDir);
  }
  return index;
}

export function mirrorRemaps(
  headProjectRoot: string,
  snapshotProjectRoot: string,
): PathRemap[] {
  const top = findGitTop(headProjectRoot);
  if (top === undefined) return [];
  const segments = projectPrefixSegments(headProjectRoot);
  let snapshotTop = snapshotProjectRoot;
  for (let i = 0; i < segments.length; i++) {
    snapshotTop = dirname(snapshotTop);
  }
  const snapshotTopCanonical = canonicalFsPath(snapshotTop);
  const byKey = new Map<string, string[]>();
  for (const levelSegments of chainLevelSegments(segments)) {
    byKey.set(levelSegments.join("/"), levelSegments);
  }
  for (const levelSegments of packageFolderSegments(snapshotTop)) {
    byKey.set(levelSegments.join("/"), levelSegments);
  }
  const remaps: PathRemap[] = [];
  for (const levelSegments of byKey.values()) {
    const headModules = join(top, ...levelSegments, "node_modules");
    if (!existsSync(headModules)) continue;
    remaps.push({
      from: canonicalFsPath(headModules),
      to: join(snapshotTopCanonical, ...levelSegments, "node_modules"),
    });
  }
  return remaps;
}

function materializeMirrors(
  extractRoot: string,
  projectRoot: string,
  levelSegsList: string[][],
): void {
  const top = findGitTop(projectRoot);
  if (top === undefined) return;
  const levels = mirrorLevels(top, levelSegsList);
  let manifests: Map<string, string> | undefined;
  for (const level of levels) {
    const wtModules = join(top, ...level.segments, "node_modules");
    const exModules = join(extractRoot, ...level.segments, "node_modules");
    if (existsSync(exModules)) continue;
    const classified = level.entries.map((entry) => {
      const wtEntry = join(wtModules, ...entry.name.split("/"));
      let real: string | undefined;
      if (entry.linkTarget !== "") {
        try {
          real = realpathSync(wtEntry);
        } catch {}
      } else {
        real = wtEntry;
      }
      const rel =
        real !== undefined && isInside(top, real)
          ? relative(top, real)
          : undefined;
      const inRepoRel =
        rel !== undefined && !rel.split(/[\\/]/).includes("node_modules")
          ? rel
          : undefined;
      return { entry, real, inRepoRel };
    });
    try {
      if (!classified.some((c) => c.inRepoRel !== undefined)) {
        mkdirSync(join(exModules, ".."), { recursive: true });
        makeLink(wtModules, exModules);
        continue;
      }
      mkdirSync(exModules, { recursive: true });
      for (const c of classified) {
        const dest = join(exModules, ...c.entry.name.split("/"));
        let target: string | undefined;
        if (c.inRepoRel !== undefined) {
          const exTarget = join(extractRoot, ...c.inRepoRel.split(/[\\/]/));
          if (existsSync(exTarget)) {
            target = exTarget;
          } else {
            manifests ??= extractManifestIndex(extractRoot);
            const baseRel = manifests.get(c.entry.name);
            if (baseRel !== undefined) {
              target =
                baseRel === ""
                  ? extractRoot
                  : join(extractRoot, ...baseRel.split("/"));
            }
          }
        } else if (c.real !== undefined) {
          target = c.real;
        }
        if (target === undefined) continue;
        try {
          mkdirSync(join(dest, ".."), { recursive: true });
          makeLink(target, dest);
        } catch {}
      }
    } catch {}
  }
}

const CACHE_ENTRY_DB_REL = ".codemap/index.db";

export function worktreeDatabasePath(worktreePath: string): string {
  return join(worktreePath, CACHE_ENTRY_DB_REL);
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
 * Populate a cache entry atomically: per-pid temp dir → caller's `reindex`
 * builds the DB → POSIX `rename` to the final slot.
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
  const indexPath = `${tmpPath}.index`;
  const finalPath = cacheEntryPath(opts.sha, opts);

  const segments = projectPrefixSegments(opts.projectRoot);
  let cleanup = true;
  try {
    mkdirSync(tmpPath, { recursive: true });
    const extracted = extractSnapshot(opts, segments, tmpPath, indexPath);
    if (extracted !== null) return extracted;

    const reindexPath = join(tmpPath, ...segments);
    if (existsSync(reindexPath) && !statSync(reindexPath).isDirectory()) {
      rmSync(reindexPath, { force: true });
    }
    mkdirSync(reindexPath, { recursive: true });

    const levelSegsList = allMirrorLevelSegments(tmpPath, opts.projectRoot);
    const stamp = mirrorStampForLevels(opts.projectRoot, levelSegsList);
    materializeMirrors(tmpPath, opts.projectRoot, levelSegsList);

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

    writeMirrorStamp(tmpPath, levelSegsList, stamp);

    try {
      renameSync(tmpPath, finalPath);
      cleanup = false;
    } catch {
      const winner = lookupCacheEntry(opts.sha, opts);
      if (winner !== undefined) return use(winner);
      try {
        removeWorktree(finalPath);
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
    if (cleanup && existsSync(tmpPath)) {
      removeWorktree(tmpPath);
    }
    removeWorktree(indexPath);
    removeWorktree(`${indexPath}.lock`);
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

function extractSnapshot(
  opts: PopulateOpts,
  segments: string[],
  tmpPath: string,
  indexPath: string,
): WorktreeError | null {
  const failed = (stage: string, stderr: string): WorktreeError => ({
    // `worktree-add-failed` code retained for API stability — external
    // consumers discriminate on `code`, not the underlying primitive.
    code: "worktree-add-failed",
    error: `codemap audit: git ${stage} failed for sha ${opts.sha}${
      stderr ? ` (${stderr})` : ""
    }.`,
  });
  const top = findGitTop(opts.projectRoot) ?? opts.projectRoot;
  // External: git-lfs run by checkout would download pointer targets an
  // audit never reads; `lfs.skipSmudge` passes a real git-lfs's pointers
  // through (the `GIT_LFS_SKIP_SMUDGE` env var instead makes its process
  // filter re-clean them), the `cat` override covers a missing git-lfs, and
  // `filter.lfs.process` stays put because an empty value makes it fail.
  const env: NodeJS.ProcessEnv = {
    ...gitSpawnEnv(),
    GIT_INDEX_FILE: indexPath,
  };
  const checkoutOptions = [
    "-c",
    "lfs.skipSmudge=true",
    "-c",
    "filter.lfs.smudge=cat",
    "-c",
    "filter.lfs.clean=cat",
    "-c",
    "core.longpaths=true",
  ];
  const prefixPath = `${tmpPath.split(sep).join("/")}/`;
  const readTree = (): WorktreeError | null => {
    const result = spawnSync("git", ["read-tree", opts.sha], {
      cwd: top,
      env,
    });
    return result.status === 0
      ? null
      : failed("read-tree", result.stderr.toString().trim());
  };
  const checkoutAll = (): WorktreeError | null => {
    const result = spawnSync(
      "git",
      [
        ...checkoutOptions,
        "checkout-index",
        "-f",
        "-a",
        `--prefix=${prefixPath}`,
      ],
      { cwd: top, env },
    );
    return result.status === 0
      ? null
      : failed("checkout-index", result.stderr.toString().trim());
  };

  if (segments.length === 0) {
    return readTree() ?? checkoutAll();
  }

  // External: spawnSync's default maxBuffer (1 MiB) truncates a monorepo
  // name list; names alone stay far below this cap.
  const listing = spawnSync(
    "git",
    ["ls-tree", "-r", "-z", "--name-only", opts.sha],
    { cwd: top, env: gitSpawnEnv(), maxBuffer: 256 * 1024 * 1024 },
  );
  if (listing.status !== 0) {
    return failed("ls-tree", listing.stderr.toString().trim());
  }

  // External: raw bytes, so a name with non-ASCII, a line break or a
  // leading `-` reaches checkout-index verbatim; `-z` keeps git from quoting.
  const prefix = Buffer.from(segments.join("/"), "utf8");
  const prefixSlash = Buffer.concat([prefix, Buffer.from("/")]);
  const jsonSuffix = Buffer.from(".json");
  const names: Buffer[] = [];
  let hasPrefix = false;
  let start = 0;
  const bytes: Buffer = listing.stdout;
  for (let i = 0; i <= bytes.length; i++) {
    if (i !== bytes.length && bytes[i] !== 0) continue;
    if (i === start) {
      start = i + 1;
      continue;
    }
    const name = bytes.subarray(start, i);
    start = i + 1;
    const underPrefix =
      name.equals(prefix) ||
      (name.length > prefixSlash.length &&
        name.subarray(0, prefixSlash.length).equals(prefixSlash));
    if (underPrefix) hasPrefix = true;
    const isJson =
      name.length >= jsonSuffix.length &&
      name.subarray(name.length - jsonSuffix.length).equals(jsonSuffix);
    if (underPrefix || isJson) names.push(name);
  }
  if (!hasPrefix) return null;

  const readFailed = readTree();
  if (readFailed !== null) return readFailed;
  const input = Buffer.concat(
    names.flatMap((name) => [name, Buffer.from([0])]),
  );
  const result = spawnSync(
    "git",
    [
      ...checkoutOptions,
      "checkout-index",
      "-f",
      "-z",
      "--stdin",
      `--prefix=${prefixPath}`,
    ],
    { cwd: top, env, input },
  );
  return result.status === 0
    ? null
    : failed("checkout-index", result.stderr.toString().trim());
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
    if (name.startsWith(".tmp.")) {
      const pid = Number(name.split(".")[3]);
      const isStopped = Number.isInteger(pid) && !isProcessAlive(pid);
      if (isStopped || now - stat.mtimeMs > 10 * 60 * 1000) {
        removeWorktree(path);
      }
      continue;
    }
    if (!stat.isDirectory()) continue;
    if (/^v\d+(\.\d+)?-/.test(name) && !name.startsWith(entryNamePrefix())) {
      removeWorktree(path);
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
          total += lstatSync(full).size;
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
