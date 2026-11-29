import { spawnSync } from "node:child_process";

/** Cap for Git plumbing output (a 100k-file tree is ~5 MB of NUL-separated paths). */
export const GIT_PATH_BUFFER_BYTES = 64 * 1024 * 1024;

/**
 * Every path Git considers part of the project: tracked plus untracked files,
 * minus everything `.gitignore` excludes. `undefined` when `root` is not a Git
 * work tree, so callers can fall back to globbing.
 */
export function listGitFiles(root: string): Set<string> | undefined {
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
export function getGitIgnoredPaths(
  root: string,
  paths: Set<string>,
): Set<string> {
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
