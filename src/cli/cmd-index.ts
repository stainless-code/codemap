import { statSync } from "node:fs";
import { extname, join } from "node:path";

import {
  normalizeProjectPath,
  VALID_EXTENSIONS,
} from "../application/index-engine";
import { IndexLockHeldError } from "../application/index-lock";
import { runCodemapIndex } from "../application/run-index";
import { closeDb, openDb } from "../db";
import { PackageLoadError } from "../lazy-packages";
import { getProjectRoot } from "../runtime";
import { bootstrapCodemap } from "./bootstrap-codemap";
import { parseIndexFilesArgs } from "./bootstrap.js";

/** Incremental/full index, or targeted `--files` via `parseIndexFilesArgs`. */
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
  const targetFiles = parseIndexFilesArgs(args);
  const refused = (targetFiles ?? []).flatMap((path) => {
    const inProject = normalizeProjectPath(getProjectRoot(), path);
    if (inProject === null) {
      return `"${path}" is not a file inside the project ${getProjectRoot()}`;
    }
    try {
      const stat = statSync(join(getProjectRoot(), inProject), {
        throwIfNoEntry: false,
      });
      return stat?.isDirectory()
        ? `"${path}" is a folder, not a file. Name the files to index.`
        : [];
    } catch (error) {
      // Such as `src/a.ts/`, which names a file as if it were a folder.
      return `"${path}" can't be read (${(error as NodeJS.ErrnoException).code}). Name the files to index.`;
    }
  });
  if (refused.length > 0) {
    for (const reason of refused) console.error(`codemap: ${reason}`);
    process.exit(1);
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
