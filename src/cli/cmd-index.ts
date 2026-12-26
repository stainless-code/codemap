import { existsSync } from "node:fs";
import { extname } from "node:path";

import { VALID_EXTENSIONS } from "../application/index-engine";
import { IndexLockHeldError } from "../application/index-lock";
import { runCodemapIndex } from "../application/run-index";
import { closeDb, indexedFileLookup, openDb } from "../db";
import { PackageLoadError } from "../lazy-packages";
import { getCodemapConfig, getProjectRoot } from "../runtime";
import { bootstrapCodemap } from "./bootstrap-codemap";
import { parseIndexFilesArgs } from "./bootstrap.js";
import { selectIndexFiles } from "./index-files-selection";

export async function runIndexCmd(opts: {
  root: string;
  configFile: string | undefined;
  stateDir?: string | undefined;
  fts5Cli?: boolean | undefined;
  clonesCli?: boolean | undefined;
  churnLinesCli?: boolean | undefined;
  churnSinceCli?: string | undefined;
  rest: string[];
}): Promise<void> {
  try {
    await bootstrapCodemap(opts);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }

  const args = opts.rest;
  const rawPaths = parseIndexFilesArgs(args);
  const targetFiles = rawPaths === null ? null : chooseTargetFiles(rawPaths);
  if (targetFiles === undefined) return;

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

function chooseTargetFiles(rawPaths: string[]): string[] | undefined {
  const root = getProjectRoot();
  const probe = openIndexedLookup();
  const selection = selectIndexFiles({
    root,
    rawPaths,
    isIndexed: probe?.has ?? (() => false),
  });
  if (probe !== undefined) closeDb(probe.db, { readonly: true });

  if (selection.kind === "refuse") {
    for (const reason of selection.reasons) console.error(`codemap: ${reason}`);
    process.exit(1);
  }
  if (selection.skippedOutside > 0) {
    console.warn(
      `  --files: skipped ${selection.skippedOutside} path(s) outside this project`,
    );
  }
  for (const raw of selection.unmatched) {
    console.warn(`  --files: no project file matches "${raw}" (skipped)`);
  }
  if (selection.targetFiles.length > 0) return selection.targetFiles;
  console.error(
    selection.unmatched.length > 0
      ? "codemap: --files: nothing was indexed."
      : `codemap: --files: none of the paths belongs to the project at ${root}; nothing was indexed.`,
  );
  return undefined;
}

function openIndexedLookup():
  | { db: ReturnType<typeof openDb>; has: (path: string) => boolean }
  | undefined {
  const { databasePath } = getCodemapConfig();
  if (databasePath !== ":memory:" && !existsSync(databasePath)) {
    return undefined;
  }
  try {
    const db = openDb();
    return { db, has: indexedFileLookup(db).has };
  } catch {
    return undefined;
  }
}
