import { statSync } from "node:fs";
import { isAbsolute, join, posix, sep } from "node:path";

import { normalizeProjectPath } from "../application/index-engine";
import { createProjectPathNormalizer, projectRepoPrefix } from "../repo-paths";

export type IndexFilesSelection =
  | { kind: "refuse"; reasons: string[] }
  | { kind: "none-belongs" }
  | {
      kind: "index";
      targetFiles: string[];
      skippedOutside: number;
      unmatched: string[];
    };

export function selectIndexFiles(opts: {
  root: string;
  rawPaths: string[];
  isIndexed: (path: string) => boolean;
}): IndexFilesSelection {
  const { root } = opts;
  const normalizePath = createProjectPathNormalizer(root);
  const entries: { raw: string; normalized: string; onDisk: boolean }[] = [];
  const refused: string[] = [];
  for (const raw of opts.rawPaths) {
    const normalized = normalizePath(raw);
    const inProject = normalizeProjectPath(root, normalized);
    if (inProject === null) {
      refused.push(`"${raw}" is not a file inside the project ${root}`);
      continue;
    }
    let stat: ReturnType<typeof statSync> | undefined;
    try {
      stat = statSync(join(root, inProject), { throwIfNoEntry: false });
    } catch (error) {
      refused.push(
        `"${raw}" can't be read (${(error as NodeJS.ErrnoException).code}). Name the files to index.`,
      );
      continue;
    }
    if (stat?.isDirectory()) {
      refused.push(
        `"${raw}" is a folder, not a file. Name the files to index.`,
      );
      continue;
    }
    entries.push({ raw, normalized, onDisk: stat !== undefined });
  }
  if (refused.length > 0) return { kind: "refuse", reasons: refused };

  const missing = entries.filter((entry) => !entry.onDisk);
  if (missing.length === 0) {
    return {
      kind: "index",
      targetFiles: entries.map((entry) => entry.normalized),
      skippedOutside: 0,
      unmatched: [],
    };
  }

  const prefix = projectRepoPrefix(root);
  const indexedDeleted = new Set<string>();
  const unmatched: string[] = [];
  let skippedOutside = 0;
  for (const entry of missing) {
    if (opts.isIndexed(entry.normalized)) {
      indexedDeleted.add(entry.normalized);
      continue;
    }
    const rawNorm = isAbsolute(entry.raw)
      ? entry.raw
      : posix.normalize(
          sep === "\\" ? entry.raw.split("\\").join("/") : entry.raw,
        );
    const inProjectFolder =
      prefix === "" ||
      isAbsolute(entry.raw) ||
      rawNorm === prefix ||
      rawNorm.startsWith(`${prefix}/`);
    if (inProjectFolder) unmatched.push(entry.raw);
    else skippedOutside++;
  }

  const matchedOnDisk = entries.some((entry) => entry.onDisk);
  if (!matchedOnDisk && indexedDeleted.size === 0) {
    return { kind: "none-belongs" };
  }
  return {
    kind: "index",
    targetFiles: entries
      .filter((entry) => entry.onDisk || indexedDeleted.has(entry.normalized))
      .map((entry) => entry.normalized),
    skippedOutside,
    unmatched,
  };
}
