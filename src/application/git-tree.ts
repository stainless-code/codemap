import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, posix, resolve } from "node:path";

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

function git(root: string, args: string[]): GitOutput | undefined {
  const { status, stdout, stderr } = spawnSync("git", args, {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, LC_ALL: "C" },
    maxBuffer: GIT_PATH_BUFFER_BYTES,
  });
  if (status !== 0) return undefined;
  return { stdout, isIncomplete: INCOMPLETE_WARNING.test(stderr) };
}

const STATUS = [
  "status",
  "--porcelain",
  "-z",
  "--no-renames",
  "--untracked-files=all",
];

/** `undefined` without a Git work tree or a first commit. */
export function readGitTree(
  config: ResolvedCodemapConfig,
): GitTree | undefined {
  const { root } = config;
  const position = git(root, ["rev-parse", "--show-prefix", "HEAD"]);
  if (position === undefined) return undefined;
  // The folder name before the last line break may hold one itself.
  const lines = position.stdout.trimEnd();
  const headStart = lines.lastIndexOf("\n") + 1;
  const head = lines.slice(headStart);
  const prefix = lines.slice(0, Math.max(0, headStart - 1));

  const staged = git(root, ["ls-files", "--stage", "-z"]);
  const status =
    staged &&
    git(root, [
      ...STATUS,
      "--ignored=matching",
      "--ignore-submodules=all",
      "--",
      ".",
    ]);
  if (!status || staged.isIncomplete || status.isIncomplete) {
    return readGitTreeSlowly(root, head, prefix);
  }

  const files = new Set<string>();
  /** Folders Git names but does not look into: ignored, or another repository. */
  const closedFolders: string[] = [];
  for (const record of staged.stdout.split("\0")) {
    const path = record.slice(record.indexOf("\t") + 1);
    if (path === "") continue;
    if (record.startsWith("160000")) closedFolders.push(`${path}/`);
    else files.add(path);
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
  return { head, files, dirty, manifests };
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
