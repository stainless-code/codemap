import { extname } from "node:path";

import {
  normalizeProjectPath,
  VALID_EXTENSIONS,
} from "../application/index-engine";
import { IndexLockHeldError } from "../application/index-lock";
import { runCodemapIndex } from "../application/run-index";
import { closeDb, openDb } from "../db";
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
  const outside = targetFiles?.filter(
    (path) => normalizeProjectPath(getProjectRoot(), path) === null,
  );
  if (outside?.length) {
    for (const path of outside) {
      console.error(
        `codemap: "${path}" is not a file inside the project ${getProjectRoot()}`,
      );
    }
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
    if (err instanceof IndexLockHeldError) {
      console.error(err.message);
      process.exit(1);
    }
    throw err;
  } finally {
    closeDb(db);
  }
}
