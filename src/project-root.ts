import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import {
  resolveStateDir,
  STATE_CONFIG_BASENAMES,
  STATE_DB_NAME,
} from "./application/state-dir";
import { gitSpawnEnv } from "./git-env";
import { canonicalFsPath } from "./path-containment";
import { findGitTop } from "./repo-paths";

const FIRST_NAMES_BYTES = 4096;

export interface ProjectRoot {
  root: string;
  isAboveHere: boolean;
}

export function chooseProjectRoot(
  opts: { given?: string | undefined; stateDir?: string | undefined } = {},
): ProjectRoot {
  const named = opts.given ?? process.env.CODEMAP_ROOT;
  if (named) return { root: resolve(named), isAboveHere: false };
  const here = canonicalFsPath(process.cwd());
  const root = findProjectAround(here, opts.stateDir) ?? here;
  return { root, isAboveHere: root !== here };
}

function findProjectAround(
  here: string,
  stateDir: string | undefined,
): string | undefined {
  const top = findGitTop(here);
  if (top === undefined || top === here) return undefined;
  const stateDirOf = (root: string) =>
    resolveStateDir({
      root,
      cliFlag: stateDir,
      env: process.env.CODEMAP_STATE_DIR,
    });
  const isSharedByAll = stateDirOf(here) === stateDirOf(top);
  return (
    (isSharedByAll ? undefined : findStateAround(here, top, stateDirOf)) ??
    (hasTrackedFiles(here) ? top : undefined)
  );
}

function findStateAround(
  here: string,
  top: string,
  stateDirOf: (folder: string) => string,
): string | undefined {
  let topmostIndexed: string | undefined;
  for (let folder = here; ; folder = dirname(folder)) {
    const stateDir = stateDirOf(folder);
    const holds = (name: string) => existsSync(join(stateDir, name));
    if (existsSync(stateDir)) {
      if (STATE_CONFIG_BASENAMES.some(holds)) return folder;
      if (holds(STATE_DB_NAME)) topmostIndexed = folder;
    }
    if (folder === top) return topmostIndexed;
  }
}

function hasTrackedFiles(folder: string): boolean {
  const { stdout } = spawnSync("git", ["ls-files", "-z", "--", "."], {
    cwd: folder,
    env: gitSpawnEnv(folder),
    maxBuffer: FIRST_NAMES_BYTES,
  });
  return (stdout?.length ?? 0) > 0;
}
