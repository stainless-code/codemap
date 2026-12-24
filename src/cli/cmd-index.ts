import { existsSync, statSync } from "node:fs";
import { extname, isAbsolute, join, posix, sep } from "node:path";

import {
  normalizeProjectPath,
  VALID_EXTENSIONS,
} from "../application/index-engine";
import { IndexLockHeldError } from "../application/index-lock";
import { runCodemapIndex } from "../application/run-index";
import { closeDb, openDb } from "../db";
import { PackageLoadError } from "../lazy-packages";
import {
  createProjectPathNormalizer,
  findGitTop,
  projectRepoPrefix,
} from "../repo-paths";
import { getCodemapConfig, getProjectRoot } from "../runtime";
import { bootstrapCodemap } from "./bootstrap-codemap";
import { parseIndexFilesArgs } from "./bootstrap.js";

export async function runIndexCmd(opts: {
  root: string;
  configFile: string | undefined;
  stateDir?: string | undefined;
  fts5Cli?: boolean | undefined;
  clonesCli?: boolean | undefined;
  churnSinceCli?: string | undefined;
  rest: string[];
}): Promise<void> {
  await bootstrapCodemap(opts);

  const args = opts.rest;
  const rawTargetFiles = parseIndexFilesArgs(args);
  const root = getProjectRoot();
  const normalizePath = createProjectPathNormalizer(root);
  const entries: { raw: string; normalized: string; onDisk: boolean }[] = [];
  const refused: string[] = [];
  for (const raw of rawTargetFiles ?? []) {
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
  if (refused.length > 0) {
    for (const reason of refused) console.error(`codemap: ${reason}`);
    process.exit(1);
  }
  let targetFiles =
    rawTargetFiles === null ? null : entries.map((entry) => entry.normalized);
  const missing = entries.filter((entry) => !entry.onDisk);
  if (targetFiles !== null && missing.length > 0) {
    const prefix = projectRepoPrefix(root);
    const gitTop = findGitTop(root);
    const databasePath = getCodemapConfig().databasePath;
    let probeDb: ReturnType<typeof openDb> | undefined;
    const indexedCache = new Map<string, boolean>();
    const isIndexed = (candidate: string): boolean => {
      const hit = indexedCache.get(candidate);
      if (hit !== undefined) return hit;
      let found = false;
      if (databasePath === ":memory:" || existsSync(databasePath)) {
        try {
          probeDb ??= openDb();
          const row = probeDb
            .query("SELECT 1 FROM files WHERE path = ?")
            .get(candidate);
          found = row !== undefined && row !== null;
        } catch {
          found = false;
        }
      }
      indexedCache.set(candidate, found);
      return found;
    };
    const indexedDeleted = new Set<string>();
    const projectLike: string[] = [];
    let otherPackageCount = 0;
    for (const entry of missing) {
      if (isIndexed(entry.normalized)) {
        indexedDeleted.add(entry.normalized);
        continue;
      }
      const rawNorm = isAbsolute(entry.raw)
        ? entry.raw
        : posix.normalize(
            sep === "\\" ? entry.raw.split("\\").join("/") : entry.raw,
          );
      const wasStripped =
        prefix !== "" &&
        !isAbsolute(entry.raw) &&
        (rawNorm === prefix || rawNorm.startsWith(`${prefix}/`)) &&
        entry.normalized !== rawNorm;
      if (
        wasStripped ||
        isAbsolute(entry.raw) ||
        !isOtherPackagePath(gitTop, rawNorm)
      ) {
        projectLike.push(entry.raw);
      } else {
        otherPackageCount++;
      }
    }
    if (probeDb !== undefined) closeDb(probeDb, { readonly: true });
    const matchedOnDisk = entries.some((entry) => entry.onDisk);
    if (!matchedOnDisk && indexedDeleted.size === 0) {
      console.error(
        `codemap: --files: none of the paths belongs to the project at ${root}; nothing was indexed.`,
      );
      return;
    }
    if (otherPackageCount > 0) {
      console.warn(
        `  --files: skipped ${otherPackageCount} path(s) outside this project`,
      );
    }
    for (const raw of projectLike) {
      console.warn(`  --files: no project file matches "${raw}" (skipped)`);
    }
    targetFiles = entries
      .filter((entry) => entry.onDisk || indexedDeleted.has(entry.normalized))
      .map((entry) => entry.normalized);
  }
  const db = openDb();
  try {
    if (targetFiles !== null) {
      for (const f of targetFiles) {
        if (!VALID_EXTENSIONS.has(extname(f).toLowerCase())) {
          console.warn(`  ${f}: non-standard extension, indexing as text`);
        }
      }
      await runCodemapIndex(db, {
        mode: "files",
        files: targetFiles,
      });
    } else {
      const fullRebuild = args.includes("--full");
      const reportPerformance = args.includes("--performance");
      await runCodemapIndex(db, {
        mode: fullRebuild ? "full" : "incremental",
        performance: reportPerformance,
      });
    }
  } catch (err) {
    if (err instanceof IndexLockHeldError || err instanceof PackageLoadError) {
      console.error(err.message);
      process.exit(1);
    }
    throw err;
  } finally {
    closeDb(db);
  }
}

function isOtherPackagePath(
  gitTop: string | undefined,
  candidate: string,
): boolean {
  if (gitTop === undefined || candidate.startsWith("../")) return false;
  const parts = candidate
    .split("/")
    .filter((part) => part !== "" && part !== ".");
  for (let count = parts.length - 1; count >= 2; count--) {
    if (existsSync(join(gitTop, ...parts.slice(0, count)))) return true;
  }
  return false;
}
