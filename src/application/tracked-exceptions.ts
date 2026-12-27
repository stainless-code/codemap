import { posix } from "node:path";

import type { ResolvedCodemapConfig } from "../config";
import { createDiskSpelling } from "../disk-spelling";
import { indexablePathStat } from "../path-containment";
import { isPathExcluded } from "../runtime";
import { findGitIndexFile, listTrackedFiles } from "./git-tree";

export type ExcludedNames = Pick<
  ResolvedCodemapConfig,
  "root" | "excludeDirNames" | "excludeTrackedDirNames"
>;

function pickExceptions(
  { root, excludeDirNames, excludeTrackedDirNames }: ExcludedNames,
  gitFiles: Iterable<string>,
): string[] {
  const paths = [...gitFiles].filter(
    (path) =>
      isPathExcluded(path.toLowerCase(), excludeDirNames) &&
      !isPathExcluded(path, excludeTrackedDirNames),
  );
  if (paths.length === 0) return [];
  const spell = createDiskSpelling(root);
  return spell === undefined ? paths : [...new Set(paths.map(spell))];
}

export function findTrackedExceptions(
  names: ExcludedNames,
  gitFiles: Iterable<string>,
): string[] {
  const safeDirs = new Set<string>();
  return pickExceptions(names, gitFiles).filter(
    (path) => indexablePathStat(names.root, path, safeDirs)?.isFile() === true,
  );
}

export function followTrackedExceptions(names: ExcludedNames) {
  const canHaveAny = [...names.excludeDirNames].some(
    (name) => !names.excludeTrackedDirNames.has(name),
  );
  const indexFile = canHaveAny ? findGitIndexFile(names.root) : undefined;
  let paths: ReadonlySet<string> = new Set();
  return {
    indexFile,
    hasFileOrFolder: (path: string): boolean => paths.has(path),
    readAgain(): { hasChanged: boolean; added: string[] } {
      const tracked = canHaveAny ? listTrackedFiles(names.root) : undefined;
      if (tracked === undefined) return { hasChanged: false, added: [] };
      const before = paths;
      paths = withFolders(pickExceptions(names, tracked));
      const added = [...paths].filter((path) => !before.has(path));
      const isAnyGone = [...before].some((path) => !paths.has(path));
      return { hasChanged: isAnyGone || added.length > 0, added };
    },
  };
}

function withFolders(files: readonly string[]): Set<string> {
  const all = new Set<string>();
  for (const file of files) {
    for (
      let path = file;
      path !== "." && !all.has(path);
      path = posix.dirname(path)
    ) {
      all.add(path);
    }
  }
  return all;
}
