import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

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
  for (let folder = here; ; folder = dirname(folder)) {
    if (holdsProject(folder, stateDir)) return folder;
    if (folder === top) break;
  }
  return hasTrackedFiles(here) ? top : undefined;
}

function holdsProject(folder: string, stateDir: string | undefined): boolean {
  if (stateDir !== undefined && isAbsolute(stateDir)) return false;
  const state = resolveStateDir({ root: folder, cliFlag: stateDir });
  return (
    existsSync(state) &&
    [STATE_DB_NAME, ...STATE_CONFIG_BASENAMES].some((name) =>
      existsSync(join(state, name)),
    )
  );
}

function hasTrackedFiles(folder: string): boolean {
  const { stdout } = spawnSync("git", ["ls-files", "-z", "--", "."], {
    cwd: folder,
    env: gitSpawnEnv(folder),
    maxBuffer: FIRST_NAMES_BYTES,
  });
  return (stdout?.length ?? 0) > 0;
}
