import { isAbsolute, join } from "node:path";

import { findGitTop } from "./repo-paths";

const GIT_REPO_VARS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_PREFIX",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_NAMESPACE",
  "GIT_SHALLOW_FILE",
  "GIT_GRAFT_FILE",
];

export function resolveIntentionalGitPair(
  cwd: string,
): { gitDir: string; workTree: string } | undefined {
  const gitDir = process.env.GIT_DIR;
  const workTree = process.env.GIT_WORK_TREE;
  if (!gitDir || !workTree) return undefined;
  if (findGitTop(cwd) !== undefined) return undefined;
  return {
    gitDir: isAbsolute(gitDir) ? gitDir : join(cwd, gitDir),
    workTree: isAbsolute(workTree) ? workTree : join(cwd, workTree),
  };
}

export function gitEnvWithoutRepoVars(
  cwd: string = process.cwd(),
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const name of GIT_REPO_VARS) delete env[name];
  const pair = resolveIntentionalGitPair(cwd);
  if (pair) {
    env.GIT_DIR = pair.gitDir;
    env.GIT_WORK_TREE = pair.workTree;
  }
  return env;
}

export function gitSpawnEnv(
  cwd: string = process.cwd(),
): Record<string, string | undefined> {
  const env = gitEnvWithoutRepoVars(cwd);
  env.LC_ALL = "C";
  env.LANG = "C";
  return env;
}
