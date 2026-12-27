import { execFile, spawnSync } from "node:child_process";
import type { SpawnSyncReturns } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";

import { isDefaultInclude } from "../config";
import type { ResolvedCodemapConfig } from "../config";
import { createDiskSpelling } from "../disk-spelling";
import { gitSpawnEnv, resolveIntentionalGitPair } from "../git-env";
import { globSync } from "../glob-sync";
import { indexablePathStat } from "../path-containment";
import { isPathExcluded } from "../runtime";
import { fileState } from "./outer-files";

export const GIT_PATH_BUFFER_BYTES = 64 * 1024 * 1024;

export interface GitTree {
  head: string;
  files: Set<string>;
  dirty: string[];
  unwatched?: string[];
  manifests?: string[];
}

interface GitOutput {
  stdout: string;
  isIncomplete: boolean;
}

/** Not for hints, line-ending warnings, traces or a missing fsmonitor. */
const INCOMPLETE_WARNING =
  /^(?:warning|error): (?!.*fsmonitor)(?:unable to|could not|cannot|failed to)\b/m;

function gitOptions(root: string) {
  return {
    cwd: root,
    encoding: "utf8",
    env: { ...gitSpawnEnv(root), GIT_OPTIONAL_LOCKS: "0" },
    maxBuffer: GIT_PATH_BUFFER_BYTES,
  } as const;
}

function toOutput(stdout: string, stderr: string): GitOutput {
  return { stdout, isIncomplete: INCOMPLETE_WARNING.test(stderr) };
}

export function runGit(
  root: string,
  args: string[],
  options: {
    env?: NodeJS.ProcessEnv;
    input?: Buffer;
    encoding?: BufferEncoding;
  } = {},
): SpawnSyncReturns<string> {
  const defaults = gitOptions(root);
  return spawnSync("git", args, {
    ...defaults,
    ...options,
    env: { ...defaults.env, ...options.env },
  });
}

const MISSING_OBJECT =
  /could not fetch [0-9a-f]+ from promisor remote|unable to read (?:tree |sha1 file of .*)?\(?[0-9a-f]{40}|failed to unpack tree object|not a tree object/;

export function lacksObjects(stderr: string): boolean {
  return MISSING_OBJECT.test(stderr);
}

export function missingFilesMessage(
  commit: string,
  stderr: string,
): string | undefined {
  if (!lacksObjects(stderr)) return undefined;
  const reason = /^(?!warning:).*\S/im.exec(stderr)?.[0];
  return `The files of the base commit ${commit} aren't in this clone, and Git could not download them. Git says: ${reason}`;
}

function git(root: string, args: string[]): GitOutput | undefined {
  const { status, stdout, stderr } = runGit(root, args);
  return status === 0 ? toOutput(stdout, stderr) : undefined;
}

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

const LISTED = [
  "ls-files",
  "--cached",
  "--others",
  "--exclude-standard",
  "-t",
  "-z",
];

function parseListedFiles(
  stdout: string,
  excludeDirNames: ReadonlySet<string>,
): Set<string> {
  const files = new Set<string>();
  for (const record of stdout.split("\0")) {
    const path = record.slice(2);
    const isLeftOut =
      record.startsWith("? ") && isPathExcluded(path, excludeDirNames);
    if (path !== "" && !isLeftOut) files.add(path);
  }
  return files;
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

export function listTrackedFiles(root: string): string[] | undefined {
  return git(root, ["ls-files", "-z"])?.stdout.split("\0").filter(Boolean);
}

export function listFilesNotCheckedOut(root: string): string[] {
  const gitDir = findRepository(root)?.gitDir;
  if (!gitDir || !existsSync(join(gitDir, "info", "sparse-checkout"))) {
    return [];
  }
  // External: Git marks a file that a sparse checkout leaves out with an S.
  const listed = git(root, ["ls-files", "-t", "-z"])?.stdout.split("\0") ?? [];
  return listed
    .filter((record) => record.startsWith("S "))
    .map((record) => record.slice(2))
    .filter((path) => !existsSync(join(root, path)));
}

export function findGitIndexFile(root: string): string | undefined {
  return findRepository(root)?.index;
}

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

const MAX_LOOKS = 3;

export function readGitTree(
  config: ResolvedCodemapConfig,
  looks = MAX_LOOKS,
): GitTree | undefined {
  const { root } = config;
  for (let look = 1; ; look++) {
    const before = repositoryState(root);
    const position = git(root, POSITION);
    if (position === undefined) return undefined;
    // In this order a file that is added or committed in between is in one
    // of the two answers at least.
    const status = git(root, STATUS_WITH_IGNORED);
    const staged = status && git(root, TRACKED);
    const tree = toGitTree(config, position, staged, status);
    if (look === looks || repositoryState(root) === before) return tree;
  }
}

export async function startGitTree<T>(
  config: ResolvedCodemapConfig,
  look: () => T,
): Promise<{ tree: GitTree | undefined; seen: T }> {
  const { root } = config;
  for (let attempt = 1; attempt < MAX_LOOKS; attempt++) {
    const before = repositoryState(root);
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

function repositoryState(root: string): string | undefined {
  try {
    const repository = findRepository(root);
    if (repository === undefined) return undefined;
    const { gitDir, index } = repository;
    return [index, join(gitDir, "HEAD"), join(gitDir, "logs", "HEAD")]
      .map(fileState)
      .join(";");
  } catch {
    return undefined;
  }
}

function findRepository(
  root: string,
): { gitDir: string; index: string } | undefined {
  const pair = resolveIntentionalGitPair(root);
  const inWorkTree = (gitDir: string) => ({
    gitDir,
    index: join(gitDir, "index"),
  });
  if (pair) {
    return inWorkTree(pair.gitDir);
  }
  for (let top = root; ; top = dirname(top)) {
    const path = join(top, ".git");
    const stat = statSync(path, { throwIfNoEntry: false });
    if (stat?.isFile()) {
      const [, target] = /^gitdir: (.+)/.exec(readFileSync(path, "utf8")) ?? [];
      return target === undefined
        ? undefined
        : inWorkTree(resolve(top, target.trimEnd()));
    }
    if (stat && existsSync(join(path, "HEAD"))) return inWorkTree(path);
    if (dirname(top) === top) return undefined;
  }
}

function toGitTree(
  config: ResolvedCodemapConfig,
  position: GitOutput,
  staged: GitOutput | undefined,
  status: GitOutput | undefined,
): GitTree | undefined {
  const lines = position.stdout.trimEnd();
  const headStart = lines.lastIndexOf("\n") + 1;
  const head = lines.slice(headStart);
  const prefix = lines.slice(0, Math.max(0, headStart - 1));
  if (!staged || !status || staged.isIncomplete || status.isIncomplete) {
    return readGitTreeSlowly(config, head, prefix);
  }

  const files = new Set<string>();
  const closedFolders: string[] = [];
  const unwatched: string[] = [];
  // External: the "H 100644 <hash> <stage>\t<path>", with another letter for a marked file.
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
    else if (code !== "??") {
      dirty.push(path);
      if (/^[^DU]D$/.test(code)) files.delete(path);
    } else if (!isPathExcluded(path, config.excludeDirNames)) {
      dirty.push(path);
      files.add(path);
    }
  }
  const manifests = findManifests(config, files, ignored, closedFolders);
  return { head, files, dirty, unwatched, manifests };
}

function commonDirOf(gitDir: string): string {
  try {
    return resolve(
      gitDir,
      readFileSync(join(gitDir, "commondir"), "utf8").trim(),
    );
  } catch {
    return gitDir;
  }
}

export type LocalHistory = "contents" | "names" | "commits";

/**
 * External: which objects a partial clone has depends on what Git downloaded
 * since. Only its filter gives the same answer every time.
 */
export function readLocalHistory(root: string): LocalHistory {
  const filters = readCloneFilters(root);
  if (filters.length === 0) return "contents";
  return filters.every((filter) => filter.startsWith("blob:"))
    ? "names"
    : "commits";
}

function readCloneFilters(root: string): string[] {
  const gitDir = findRepository(root)?.gitDir;
  if (gitDir === undefined) return [];
  let config: string;
  try {
    config = readFileSync(join(commonDirOf(gitDir), "config"), "utf8");
  } catch {
    // External: Git works without this file, and reports one that it can't read.
    return [];
  }
  return config.match(/(?<=^\s*partialclonefilter\s*=\s*"?)[^\s"]+/gim) ?? [];
}

export function findOuterIgnoreFiles(root: string): string[] {
  const result = git(root, ["rev-parse", "--show-cdup", "--git-dir"]);
  if (result === undefined) return [];
  const [cdup = "", gitDir = ""] = result.stdout.split("\n");
  const commonDir = commonDirOf(resolve(root, gitDir));
  const files = [join(commonDir, "info", "exclude")];
  const depth = cdup.split("/").length - 1;
  for (let level = 1; level <= depth; level++) {
    files.push(resolve(root, "../".repeat(level), ".gitignore"));
  }
  return files;
}

function readGitTreeSlowly(
  { root, excludeDirNames }: ResolvedCodemapConfig,
  head: string,
  prefix: string,
): GitTree | undefined {
  const listed = git(root, LISTED);
  const status = listed && git(root, [...STATUS, "--", "."]);
  if (!status) return undefined;
  return {
    head,
    files: parseListedFiles(listed.stdout, excludeDirNames),
    dirty: statusRecords(status.stdout, prefix).map(([, path]) => path),
  };
}

/**
 * Git always writes paths relative to the repository; a path shorter than
 * `prefix` is an ignored folder that holds the project itself, and becomes `""`.
 */
function statusRecords(stdout: string, prefix: string): [string, string][] {
  return stdout
    .split("\0")
    .filter(Boolean)
    .map((record) => [record.slice(0, 2), record.slice(3 + prefix.length)]);
}

export const MANIFEST_NAME = /^(?:package|tsconfig)\.json$/;

function findManifests(
  { root, excludeDirNames, excludeTrackedDirNames }: ResolvedCodemapConfig,
  files: ReadonlySet<string>,
  ignored: string[],
  closedFolders: string[],
): string[] | undefined {
  const skip = new Set([...excludeDirNames, "node_modules"]);
  const ignore = [...skip].map((name) => `**/${name}/**`);
  const safeDirs = new Set<string>();
  const spell = createDiskSpelling(root) ?? ((path: string) => path);
  const pick = (paths: Iterable<string>, skipped: ReadonlySet<string>) => {
    const candidates = [...paths].filter((path) =>
      /(?:package|tsconfig)\.json$/i.test(path),
    );
    return [...new Set(candidates.map(spell))].filter(
      (path) =>
        MANIFEST_NAME.test(posix.basename(path)) &&
        !isPathExcluded(path, skipped) &&
        indexablePathStat(root, path, safeDirs)?.isFile() === true,
    );
  };
  const manifests = [
    ...pick(files, new Set([...excludeTrackedDirNames, "node_modules"])),
    ...pick(ignored, skip),
  ];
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

const SIMPLE_INCLUDE =
  /^(!)?(?:\.\/)?(?!!)((?:[^/*?[\]{}()|\\]+\/)*)(\*\*\/)?([^/]+)$/;

export function escapeRegExpText(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extensionText(part: string): string | undefined {
  if (!part.startsWith("*.")) return undefined;
  const tail = part.slice(2);
  const extensions = /^\{(.+,.+)\}$/.exec(tail)?.[1]?.split(",") ?? [tail];
  if (!extensions.every((ext) => /^[\w-]+(\.[\w-]+)*$/.test(ext))) {
    return undefined;
  }
  return `\\.(?:${extensions.map(escapeRegExpText).join("|")})`;
}

function nameText(part: string): string | undefined {
  if (part === "*") return "[^/]+";
  if (part === "**") return ".+";
  if (/\*\*|[?[\]{}()|\\]/.test(part)) return undefined;
  return part.split("*").map(escapeRegExpText).join("[^/]*");
}

function includePatternText(
  pattern: string,
): { negated: boolean; folder: string; text: string } | undefined {
  const match = SIMPLE_INCLUDE.exec(pattern);
  if (match === null) return undefined;
  const folders = (match[2] ?? "").split("/").filter(Boolean);
  if (folders.some((folder) => folder === "." || folder === "..")) {
    return undefined;
  }
  const folder = folders.join("/");
  const start = folder === "" ? "^" : `^${escapeRegExpText(folder)}/`;
  const isDeep = match[3] !== undefined;
  const parsed = { negated: match[1] !== undefined, folder };
  const extension = extensionText(match[4]!);
  if (extension !== undefined) {
    if (isDeep && folder === "") return { ...parsed, text: extension };
    return {
      ...parsed,
      text: `${start}${isDeep ? ".*" : "[^/]*"}${extension}`,
    };
  }
  const name = nameText(match[4]!);
  if (name === undefined) return undefined;
  if (isDeep && folder === "") return { ...parsed, text: `(?:^|/)${name}` };
  return { ...parsed, text: `${start}${isDeep ? "(?:.*/)?" : ""}${name}` };
}

export function includeMatcher(
  include: readonly string[],
  foldCase = false,
): ((path: string) => boolean) | undefined {
  const included: string[] = [];
  const excluded: string[] = [];
  const includedFolders: string[] = [];
  for (const pattern of include) {
    const parsed = includePatternText(pattern);
    if (parsed === undefined) return undefined;
    (parsed.negated ? excluded : included).push(parsed.text);
    if (!parsed.negated) includedFolders.push(parsed.folder);
  }
  const flags = foldCase || isDefaultInclude(include) ? "is" : "s";
  const includedRe =
    included.length > 0
      ? new RegExp(`(?:${included.join("|")})$`, flags)
      : null;
  const excludedRe =
    excluded.length > 0
      ? new RegExp(`(?:${excluded.join("|")})(?:/|$)`, flags)
      : null;
  const isRootExcluded = includedFolders.some(
    (folder) => excludedRe?.test(folder) === true,
  );
  if (isRootExcluded) return undefined;
  return (path: string): boolean =>
    includedRe !== null &&
    includedRe.test(path) &&
    !(excludedRe?.test(path) ?? false);
}
