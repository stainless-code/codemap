import { spawnSync } from "node:child_process";

/**
 * Hooks and `git rebase --exec` export these, and a fixture repo's `git add` /
 * `git commit` would then write the caller's index and object store.
 */
const FALLBACK_LOCAL_GIT_ENV = [
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_CONFIG",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_OBJECT_DIRECTORY",
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_GRAFT_FILE",
  "GIT_INDEX_FILE",
  "GIT_NO_REPLACE_OBJECTS",
  "GIT_REPLACE_REF_BASE",
  "GIT_PREFIX",
  "GIT_SHALLOW_FILE",
  "GIT_COMMON_DIR",
];

let localGitEnv: readonly string[] | undefined;

export function localGitEnvNames(): readonly string[] {
  if (localGitEnv) return localGitEnv;
  const listed = spawnSync("git", ["rev-parse", "--local-env-vars"], {
    encoding: "utf8",
    // Listing needs no repository; an inherited GIT_DIR must not affect it.
    env: { PATH: process.env.PATH ?? "" },
  });
  const names =
    listed.status === 0 ? listed.stdout.split("\n").filter(Boolean) : [];
  localGitEnv = [...new Set([...FALLBACK_LOCAL_GIT_ENV, ...names])];
  return localGitEnv;
}

export function scrubInheritedGitEnv(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const removed: string[] = [];
  for (const name of localGitEnvNames()) {
    if (env[name] === undefined) continue;
    delete env[name];
    removed.push(name);
  }
  return removed;
}

export function fixtureGitEnv(
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const copy = { ...env };
  scrubInheritedGitEnv(copy);
  return copy;
}
