import { extname } from "node:path";

import {
  LegacyChurnRefusalError,
  VALID_EXTENSIONS,
} from "../application/index-engine";
import { IndexLockHeldError } from "../application/index-lock";
import { runCodemapIndex } from "../application/run-index";
import { closeDb, openDb } from "../db";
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
  const discardLegacyChurn = args.includes("--discard-legacy-churn");
  const db = openDb();
  try {
    if (targetFiles !== null) {
      for (const f of targetFiles) {
        if (!VALID_EXTENSIONS.has(extname(f))) {
          console.warn(`  ${f}: non-standard extension, indexing as text`);
        }
      }
      // `--files` upgrades to a full rebuild whenever the schema or the
      // fingerprint says so, which is exactly where the legacy refusal fires —
      // so the opt-out has to reach that route too.
      await runCodemapIndex(db, {
        mode: "files",
        files: targetFiles,
        discardLegacyChurn,
      });
    } else {
      const fullRebuild = args.includes("--full");
      const reportPerformance = args.includes("--performance");
      await runCodemapIndex(db, {
        mode: fullRebuild ? "full" : "incremental",
        performance: reportPerformance,
        discardLegacyChurn,
      });
    }
  } catch (err) {
    if (err instanceof IndexLockHeldError) {
      console.error(err.message);
      process.exit(1);
    }
    // Nothing was dropped: print the recovery message, not a stack trace.
    if (err instanceof LegacyChurnRefusalError) {
      console.error(`codemap: ${err.message}`);
      process.exit(1);
    }
    throw err;
  } finally {
    closeDb(db);
  }
}
