import { existsSync, lstatSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";

import type { ResolvedCodemapConfig } from "../config";
import {
  canonicalFsPath,
  isWithinProjectRoot,
  projectRelativePathFromResolved,
} from "../path-containment";
import { findGitTop, projectRepoPrefix } from "../repo-paths";
import { baseCacheDir } from "./base-cache";
import { runGit } from "./git-tree";
import { compareIndex, copyIndex, removeIndex } from "./index-copy";
import type { IndexFit, IndexGoal } from "./index-copy";
import { getCurrentCommit } from "./index-engine";

export function canStartFromWorktree(config: ResolvedCodemapConfig): boolean {
  const nearest = findNearestIndex(config);
  return nearest !== undefined && "changedFiles" in nearest.fit;
}

export function startFromWorktreeIndexLocked(
  config: ResolvedCodemapConfig,
): void {
  const nearest = findNearestIndex(config);
  if (nearest === undefined) return;
  const { path, fit } = nearest;
  let misfit = "misfit" in fit ? fit.misfit : undefined;
  try {
    if (misfit === undefined) putCopyInPlace(path, config);
  } catch (error) {
    misfit = messageOf(error);
  }
  // eslint-disable-next-line no-console -- status goes to stderr
  console.error(
    misfit === undefined
      ? `Started from a copy of ${path}.`
      : `Making a new index. The one in ${path} can't be copied: ${misfit}.`,
  );
}

function putCopyInPlace(from: string, config: ResolvedCodemapConfig): void {
  const { databasePath, stateDir } = config;
  const unfinished = join(baseCacheDir(stateDir), "index.db");
  try {
    copyIndex(from, unfinished);
    removeIndex(databasePath);
    renameSync(unfinished, databasePath);
  } finally {
    removeIndex(unfinished);
  }
}

function findNearestIndex(
  config: ResolvedCodemapConfig,
): { path: string; fit: IndexFit } | undefined {
  const paths = findWorktreeIndexes(config);
  if (paths.length === 0) return undefined;
  const { root } = config;
  const goal = { config, commit: getCurrentCommit(root), gitFolder: root };
  let nearest: { path: string; fit: IndexFit } | undefined;
  let fewest = Infinity;
  for (const path of paths) {
    const fit = readFit(path, goal);
    const changedFiles = "misfit" in fit ? Infinity : fit.changedFiles;
    if (nearest === undefined || changedFiles < fewest) {
      nearest = { path, fit };
      fewest = changedFiles;
    }
    if (fewest === 0) break;
  }
  return nearest;
}

function readFit(path: string, goal: IndexGoal): IndexFit {
  try {
    return compareIndex(path, goal);
  } catch (error) {
    return { misfit: messageOf(error) };
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function findWorktreeIndexes({
  root,
  databasePath,
}: ResolvedCodemapConfig): string[] {
  const place = projectRelativePathFromResolved(root, databasePath);
  if (findGitTop(root) === undefined || place === null) return [];
  const { stdout } = runGit(root, ["worktree", "list", "--porcelain"]);
  return [...stdout.matchAll(/^worktree (.+)$/gm)]
    .map(([, top]) => canonicalFsPath(top!))
    .map((top) => ({ top, path: join(top, projectRepoPrefix(root), place) }))
    .filter(
      ({ top, path }) =>
        isOwnIndexIn(top, path) && !isSameFile(path, databasePath),
    )
    .map(({ path }) => path);
}

function isOwnIndexIn(worktree: string, databasePath: string): boolean {
  return (
    existsSync(databasePath) &&
    isWithinProjectRoot(worktree, canonicalFsPath(databasePath)) &&
    ["", "-wal", "-shm"].every((end) => isOwnPlainFile(databasePath + end))
  );
}

/** External: on Windows, Git can spell a folder in another way than the user (`c:\\` or `RUNNER~1`). */
function isSameFile(path: string, other: string): boolean {
  const [one, two] = [path, other].map((file) =>
    statSync(file, { bigint: true, throwIfNoEntry: false }),
  );
  return one !== undefined && one.ino === two?.ino && one.dev === two.dev;
}

function isOwnPlainFile(path: string): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined) return true;
  const isOwn = process.getuid === undefined || stat.uid === process.getuid();
  return isOwn && stat.isFile();
}
