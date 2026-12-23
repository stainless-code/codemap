import { execFile, spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";

import { isDefaultInclude } from "../config";
import type { ResolvedCodemapConfig } from "../config";
import { createDiskSpelling } from "../disk-spelling";
import { globSync } from "../glob-sync";
import { indexablePathStat } from "../path-containment";
import { isPathExcluded } from "../runtime";

/** Cap for Git plumbing output (a 100k-file tree is ~5 MB of NUL-separated paths). */
export const GIT_PATH_BUFFER_BYTES = 64 * 1024 * 1024;

/**
 * One look at the work tree through Git, shared by every freshness check of a
 * run. All paths are relative to the project root, also when the project is a
 * folder inside the repository.
 */
export interface GitTree {
  head: string;
  /** Files present for Git: tracked or untracked, never ignored ones. */
  files: Set<string>;
  /** Paths `git status` reports: changed, deleted or untracked. */
  dirty: string[];
  /**
   * Tracked files that `git status` was told not to look at: `assume-unchanged`
   * and `skip-worktree`. Absent when Git was not asked.
   */
  unwatched?: string[];
  /** Every `package.json` and `tsconfig.json` a walk would find; absent when only a walk can tell. */
  manifests?: string[];
}

interface GitOutput {
  stdout: string;
  /** Git answered, but could not read everything it needed. */
  isIncomplete: boolean;
}

/** Not for hints, line-ending warnings, traces or a missing fsmonitor. */
const INCOMPLETE_WARNING =
  /^(?:warning|error): (?!.*fsmonitor)(?:unable to|could not|cannot|failed to)\b/m;

function gitOptions(root: string) {
  return {
    cwd: root,
    encoding: "utf8",
    // Without optional locks, `git status` leaves the index file as it is: it
    // can't get in the way of a commit, and `repositoryState` only sees others.
    env: { ...process.env, LC_ALL: "C", GIT_OPTIONAL_LOCKS: "0" },
    maxBuffer: GIT_PATH_BUFFER_BYTES,
  } as const;
}

function toOutput(stdout: string, stderr: string): GitOutput {
  return { stdout, isIncomplete: INCOMPLETE_WARNING.test(stderr) };
}

function git(root: string, args: string[]): GitOutput | undefined {
  const { status, stdout, stderr } = spawnSync("git", args, gitOptions(root));
  return status === 0 ? toOutput(stdout, stderr) : undefined;
}

/** {@link git} beside other work, also while that blocks the event loop. */
function startGit(
  root: string,
  args: string[],
): Promise<GitOutput | undefined> {
  return new Promise((resolve) => {
    execFile("git", args, gitOptions(root), (error, stdout, stderr) =>
      resolve(error === null ? toOutput(stdout, stderr) : undefined),
    );
  });
}

const POSITION = ["rev-parse", "--show-prefix", "HEAD"];

const TRACKED = ["ls-files", "--stage", "-v", "-z"];

const STATUS = [
  "status",
  "--porcelain",
  "-z",
  "--no-renames",
  "--untracked-files=all",
];

const STATUS_WITH_IGNORED = [
  ...STATUS,
  "--ignored=matching",
  "--ignore-submodules=all",
  "--",
  ".",
];

/** How often to look at most when the repository changes during each look. */
const MAX_LOOKS = 3;

/** `undefined` without a Git work tree or a first commit. */
export function readGitTree(
  config: ResolvedCodemapConfig,
  looks = MAX_LOOKS,
): GitTree | undefined {
  const { root } = config;
  for (let look = 1; ; look++) {
    const before = repositoryState(root);
    const position = git(root, POSITION);
    if (position === undefined) return undefined;
    // In this order a file that is added or committed in between is in one of
    // the two answers at least, should this be the last look.
    const status = git(root, STATUS_WITH_IGNORED);
    const staged = status && git(root, TRACKED);
    const tree = toGitTree(config, position, staged, status);
    if (look === looks || repositoryState(root) === before) return tree;
  }
}

/**
 * {@link readGitTree} beside `look`: `git status` takes about as long as
 * everything else in a check. The three answers belong together only while
 * nobody commits or checks out, and `look` has to fit them; otherwise all of it
 * is done again. A file that `git add` moves between two answers would be in
 * neither, and count as deleted.
 */
export async function startGitTree<T>(
  config: ResolvedCodemapConfig,
  look: () => T,
): Promise<{ tree: GitTree | undefined; seen: T }> {
  const { root } = config;
  for (let attempt = 1; attempt < MAX_LOOKS; attempt++) {
    const before = repositoryState(root);
    // No repository, or one that only Git finds.
    if (before === undefined) break;
    const answers = Promise.all([
      startGit(root, POSITION),
      startGit(root, STATUS_WITH_IGNORED),
    ]);
    // Too much output for a pipe that nobody empties meanwhile, and fast.
    const staged = git(root, TRACKED);
    const seen = look();
    const [position, status] = await answers;
    const tree = position && toGitTree(config, position, staged, status);
    if (repositoryState(root) === before) return { tree, seen };
  }
  const tree = readGitTree(config, 1);
  return { tree, seen: look() };
}

/**
 * Changes with every `git add`, commit and checkout. `undefined` when there is
 * no repository to be found.
 */
function repositoryState(root: string): string | undefined {
  try {
    const repository = findRepository(root);
    if (repository === undefined) return undefined;
    const { gitDir, index } = repository;
    return [index, join(gitDir, "HEAD"), join(gitDir, "logs", "HEAD")]
      .map((path) => {
        const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
        return stat && [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join();
      })
      .join(";");
  } catch {
    return undefined;
  }
}

/**
 * The files of Git for the work tree that holds `root`, without a process. A
 * linked work tree and a submodule have a `.git` file that names the folder.
 */
function findRepository(
  root: string,
): { gitDir: string; index: string } | undefined {
  const { GIT_DIR: givenDir, GIT_INDEX_FILE: givenIndex } = process.env;
  const inWorkTree = (top: string, gitDir: string) => ({
    gitDir,
    index: givenIndex ? resolve(top, givenIndex) : join(gitDir, "index"),
  });
  if (givenDir) return inWorkTree(root, resolve(root, givenDir));
  for (let top = root; ; top = dirname(top)) {
    const path = join(top, ".git");
    const stat = statSync(path, { throwIfNoEntry: false });
    if (stat?.isFile()) {
      const [, target] = /^gitdir: (.+)/.exec(readFileSync(path, "utf8")) ?? [];
      return target === undefined
        ? undefined
        : inWorkTree(top, resolve(top, target.trimEnd()));
    }
    // Git also passes a `.git` folder that is no repository.
    if (stat && existsSync(join(path, "HEAD"))) return inWorkTree(top, path);
    if (dirname(top) === top) return undefined;
  }
}

function toGitTree(
  config: ResolvedCodemapConfig,
  position: GitOutput,
  staged: GitOutput | undefined,
  status: GitOutput | undefined,
): GitTree | undefined {
  // The folder name before the last line break may hold one itself.
  const lines = position.stdout.trimEnd();
  const headStart = lines.lastIndexOf("\n") + 1;
  const head = lines.slice(headStart);
  const prefix = lines.slice(0, Math.max(0, headStart - 1));
  if (!staged || !status || staged.isIncomplete || status.isIncomplete) {
    return readGitTreeSlowly(config.root, head, prefix);
  }

  const files = new Set<string>();
  /** Folders Git names but does not look into: ignored, or another repository. */
  const closedFolders: string[] = [];
  const unwatched: string[] = [];
  // "H 100644 <hash> <stage>\t<path>", with another letter for a marked file.
  for (const record of staged.stdout.split("\0")) {
    const path = record.slice(record.indexOf("\t") + 1);
    if (path === "") continue;
    if (record.startsWith("160000", 2)) closedFolders.push(`${path}/`);
    else files.add(path);
    if (!/^[HM]/.test(record)) unwatched.push(path);
  }
  const dirty: string[] = [];
  const ignored: string[] = [];
  for (const [code, path] of statusRecords(status.stdout, prefix)) {
    if (path === "" || path.endsWith("/")) closedFolders.push(path);
    else if (code === "!!") ignored.push(path);
    else {
      dirty.push(path);
      if (code === "??") files.add(path);
      // In a merge conflict (`UD`, `DD`) the file can still be there.
      else if (/^[^DU]D$/.test(code)) files.delete(path);
    }
  }
  const manifests = findManifests(
    config,
    [...files, ...ignored],
    closedFolders,
  );
  return { head, files, dirty, unwatched, manifests };
}

/**
 * The files with ignore rules that a watch of `root` does not report:
 * `info/exclude`, and the `.gitignore` of every folder above a project that is
 * a subfolder of its repository. None of them have to exist.
 */
export function findOuterIgnoreFiles(root: string): string[] {
  const result = git(root, ["rev-parse", "--show-cdup", "--git-dir"]);
  if (result === undefined) return [];
  const [cdup = "", gitDir = ""] = result.stdout.split("\n");
  let commonDir = resolve(root, gitDir);
  try {
    // A linked work tree shares `info/exclude` with the main one.
    commonDir = resolve(
      commonDir,
      readFileSync(join(commonDir, "commondir"), "utf8").trim(),
    );
  } catch {}
  const files = [join(commonDir, "info", "exclude")];
  const depth = cdup.split("/").length - 1;
  for (let level = 1; level <= depth; level++) {
    files.push(resolve(root, "../".repeat(level), ".gitignore"));
  }
  return files;
}

/**
 * The same answer with options every Git version knows, and without the ignored
 * files: for an older Git, and for one that could not read everything.
 */
function readGitTreeSlowly(
  root: string,
  head: string,
  prefix: string,
): GitTree | undefined {
  const listed = git(root, [
    "ls-files",
    "--cached",
    "--others",
    "--exclude-standard",
    "-z",
  ]);
  const status = listed && git(root, [...STATUS, "--", "."]);
  if (!status) return undefined;
  return {
    head,
    files: new Set(listed.stdout.split("\0").filter(Boolean)),
    dirty: statusRecords(status.stdout, prefix).map(([, path]) => path),
  };
}

/**
 * Status code and path of each record. Git always writes paths relative to the
 * repository; a path shorter than `prefix` is an ignored folder that holds the
 * project itself, and becomes `""`.
 */
function statusRecords(stdout: string, prefix: string): [string, string][] {
  return stdout
    .split("\0")
    .filter(Boolean)
    .map((record) => [record.slice(0, 2), record.slice(3 + prefix.length)]);
}

function findManifests(
  { root, excludeDirNames }: ResolvedCodemapConfig,
  files: string[],
  closedFolders: string[],
): string[] | undefined {
  const skip = new Set([...excludeDirNames, "node_modules"]);
  const ignore = [...skip].map((name) => `**/${name}/**`);
  const safeDirs = new Set<string>();
  const candidates = files.filter((path) =>
    /(?:package|tsconfig)\.json$/i.test(path),
  );
  const spell = createDiskSpelling(root) ?? ((path: string) => path);
  const manifests = [...new Set(candidates.map(spell))].filter(
    (path) =>
      /^(?:package|tsconfig)\.json$/.test(posix.basename(path)) &&
      !isPathExcluded(path, skip) &&
      indexablePathStat(root, path, safeDirs)?.isFile() === true,
  );
  const spellFolder = (folder: string): string =>
    folder === "" ? "" : `${spell(folder.slice(0, -1))}/`;
  try {
    for (const folder of new Set(closedFolders.map(spellFolder))) {
      if (isPathExcluded(folder, skip)) continue;
      const isFolder =
        folder === "" ||
        indexablePathStat(root, folder.slice(0, -1), safeDirs)?.isDirectory();
      if (!isFolder) continue;
      const cwd = join(root, folder);
      for (const path of globSync(["**/{package,tsconfig}.json"], cwd, {
        ignore,
      })) {
        manifests.push(folder + path);
      }
    }
  } catch {
    return undefined;
  }
  return manifests;
}

/**
 * False only for a path that no include pattern can match, by its extension.
 */
export function includeExtensionMatcher(
  include: readonly string[],
): (path: string) => boolean {
  const anyFolder = include.map((pattern) =>
    pattern.replace(/^.*\*(?=\.(?:\w+|\{[\w,]+\})$)/, "**/*"),
  );
  return extensionMatcher(anyFolder) ?? (() => true);
}

/**
 * A test for include patterns that only name file extensions, like the default
 * ones. `undefined` when a pattern needs the glob library.
 */
export function extensionMatcher(
  include: readonly string[],
): ((path: string) => boolean) | undefined {
  const extensions = new Set<string>();
  for (const pattern of include) {
    const match = /^\*\*\/\*\.(?:(\w+)|\{(\w+(?:,\w+)*)\})$/.exec(pattern);
    if (match === null) return undefined;
    for (const ext of (match[1] ?? match[2]!).split(",")) extensions.add(ext);
  }
  const ignoresCase = isDefaultInclude(include);
  return (path) => {
    const name = posix.basename(path);
    const dot = name.lastIndexOf(".");
    if (dot < 0) return false;
    const ext = name.slice(dot + 1);
    return extensions.has(ignoresCase ? ext.toLowerCase() : ext);
  };
}
