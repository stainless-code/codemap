import { spawnSync } from "node:child_process";

/**
 * Repository-local Git variables (`git rev-parse --local-env-vars`). Hooks and
 * `git rebase --exec` export these, and a fixture repo's `git add` / `git
 * commit` would then write the caller's index and object store.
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

/** Names Git treats as repository-local, read once from the installed Git. */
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

/**
 * Remove inherited repository-local Git variables from `process.env`, so the
 * test process and everything it spawns use the fixture repo they `cd` into.
 * Runs as the `bun test` preload (see `bunfig.toml`). Returns the removed names.
 */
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

/** A copy of `env` without repository-local Git variables, for spawned fixture Git. */
export function fixtureGitEnv(
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const copy = { ...env };
  scrubInheritedGitEnv(copy);
  return copy;
}
