import { spawnSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { join, posix } from "node:path";

import type { ResolvedCodemapConfig } from "../config";
import { globSync } from "../glob-sync";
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
  /** Every `package.json` a walk would find, ignored ones included. */
  manifests: string[];
}

function git(root: string, args: string[]): string[] | undefined {
  const result = spawnSync("git", args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: GIT_PATH_BUFFER_BYTES,
  });
  return result.status === 0 ? result.stdout.split("\0") : undefined;
}

export function isRegularFile(root: string, path: string): boolean {
  return (
    lstatSync(join(root, path), { throwIfNoEntry: false })?.isFile() === true
  );
}

/** `undefined` without a Git work tree or a first commit. */
export function readGitTree(
  config: ResolvedCodemapConfig,
): GitTree | undefined {
  const { root, excludeDirNames } = config;
  const position = git(root, ["rev-parse", "--show-prefix", "HEAD"]);
  const staged = position && git(root, ["ls-files", "--stage", "-z"]);
  const status =
    staged &&
    git(root, [
      "status",
      "--porcelain",
      "-z",
      "--no-renames",
      "--untracked-files=all",
      "--ignored=matching",
      "--ignore-submodules=all",
      "--",
      ".",
    ]);
  if (!status) return undefined;

  const [prefix, head] = position[0]!.split("\n") as [string, string];
  const files = new Set<string>();
  const dirty: string[] = [];
  const ignored: string[] = [];
  /** Folders Git names but does not look into: ignored, or another repository. */
  const closedFolders: string[] = [];

  for (const record of staged) {
    const path = record.slice(record.indexOf("\t") + 1);
    if (path === "") continue;
    if (record.startsWith("160000")) closedFolders.push(`${path}/`);
    else files.add(path);
  }
  for (const record of status) {
    if (record === "") continue;
    // Always relative to the repository. A shorter path is an ignored folder
    // that holds the project itself.
    const path = record.slice(3 + prefix.length);
    if (path === "" || path.endsWith("/")) closedFolders.push(path);
    else if (record.startsWith("!!")) ignored.push(path);
    else {
      dirty.push(path);
      if (record[1] === "D") files.delete(path);
      else if (record.startsWith("??")) files.add(path);
    }
  }

  const skip = new Set([...excludeDirNames, "node_modules"]);
  const manifests = [...files, ...ignored].filter(
    (path) =>
      posix.basename(path) === "package.json" &&
      !isPathExcluded(path, skip) &&
      isRegularFile(root, path),
  );
  for (const folder of closedFolders) {
    if (isPathExcluded(folder, skip)) continue;
    const ignore = [...skip].map((name) => `**/${name}/**`);
    for (const path of globSync(["**/package.json"], join(root, folder), {
      ignore,
    })) {
      manifests.push(folder + path);
    }
  }
  return { head, files, dirty, manifests };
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
  return (path) => {
    const name = posix.basename(path);
    const dot = name.lastIndexOf(".");
    return dot >= 0 && extensions.has(name.slice(dot + 1));
  };
}
