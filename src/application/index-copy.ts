import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";

import type { ResolvedCodemapConfig } from "../config";
import { schemaNeedsRebuild } from "../db";
import type { CodemapDatabase } from "../db";
import { openCodemapDatabase } from "../sqlite-db";
import { includeMatcher, runGit } from "./git-tree";
import { readMeta } from "./index-coverage";
import { readIndexFingerprint, settingsFingerprint } from "./index-fingerprint";
import {
  forgetIndexSettings,
  haveClonesSettingsChanged,
} from "./index-settings";
import { isNewIndexFaster } from "./new-index-choice";

export type IndexFit = { changedFiles: number } | { misfit: string };

export interface IndexGoal {
  config: ResolvedCodemapConfig;
  commit: string;
  gitFolder: string;
}

export function isFinishedIndex(db: CodemapDatabase): boolean {
  return readMeta(db, "last_indexed_commit") !== undefined;
}

export function compareIndex(databasePath: string, goal: IndexGoal): IndexFit {
  if (!existsSync(databasePath)) return { misfit: "it does not exist" };
  const db = openCodemapDatabase(databasePath, true);
  try {
    if (!isFinishedIndex(db)) return { misfit: "it is not complete" };
    if (schemaNeedsRebuild(db)) {
      return { misfit: "another version of codemap made it" };
    }
    const { config, gitFolder, commit } = goal;
    if (
      readIndexFingerprint(db)?.settings !== settingsFingerprint(config) ||
      haveClonesSettingsChanged(db, config)
    ) {
      return { misfit: "it was made with other settings" };
    }
    const from = readMeta(db, "last_indexed_commit")!;
    const changedPaths = listChangedFiles(gitFolder, from, commit);
    if (changedPaths === undefined) {
      return { misfit: "Git can't compare its commit with this one" };
    }
    const changedFiles = changedPaths.length;
    const isIncluded = includeMatcher(config.include) ?? (() => true);
    return isNewIndexFaster(db, changedPaths.filter(isIncluded))
      ? { misfit: `${changedFiles} files differ, so a new index is faster` }
      : { changedFiles };
  } finally {
    db.close();
  }
}

function listChangedFiles(
  gitFolder: string,
  from: string,
  to: string,
): string[] | undefined {
  if (from === to) return [];
  const { status, stdout } = runGit(gitFolder, [
    "diff",
    "--name-only",
    "-z",
    "--no-renames",
    "--relative",
    `${from}..${to}`,
  ]);
  return status === 0 ? stdout.split("\0").slice(0, -1) : undefined;
}

export function copyIndex(from: string, to: string): void {
  removeIndex(to);
  mkdirSync(dirname(to), { recursive: true });
  copyDatabase(from, to);
  const copy = openCodemapDatabase(to);
  try {
    copy.run("PRAGMA synchronous = OFF");
    copy.transaction(() => {
      copy.run(`
        DELETE FROM query_baselines;
        DELETE FROM coverage;
        DELETE FROM recipe_recency;
        DELETE FROM meta WHERE key LIKE 'coverage_last_%';
      `);
      forgetIndexSettings(copy);
    })();
    copy.query("PRAGMA wal_checkpoint(TRUNCATE)").get();
  } finally {
    copy.close();
  }
}

/**
 * External: `VACUUM INTO` writes every table again, 28 s for 4.7 GB where a file
 * copy takes 5 s, or none on a disk that can clone. The open transaction keeps
 * SQLite from starting the `-wal` file again, so that this file repairs what a
 * checkpoint changes meanwhile (https://sqlite.org/wal.html). The copy is made
 * by another process, because closing a file drops all locks that a process
 * has on it (https://sqlite.org/howtocorrupt.html#_posix_advisory_locks_canceled_by_a_separate_thread_doing_close_).
 */
function copyDatabase(from: string, to: string): void {
  const source = openCodemapDatabase(from, true);
  try {
    source.transaction(() => {
      source.query("SELECT 1 FROM sqlite_schema").get();
      const { status, error, stderr } = spawnSync(
        process.execPath,
        [
          "-e",
          `const { constants, copyFileSync, existsSync } = require("node:fs");
           const [from, to] = ${JSON.stringify([from, to])};
           copyFileSync(from, to, constants.COPYFILE_FICLONE);
           if (existsSync(from + "-wal")) copyFileSync(from + "-wal", to + "-wal");`,
        ],
        // External: Bun runs what the `bunfig.toml` in its folder loads (https://bun.sh/docs/runtime/bunfig#preload).
        { cwd: dirname(to), encoding: "utf8", windowsHide: true },
      );
      if (status !== 0) throw error ?? new Error(stderr.trim());
    })();
  } finally {
    source.close();
  }
}

export function removeIndex(databasePath: string): void {
  for (const end of ["", "-wal", "-shm"]) {
    rmSync(`${databasePath}${end}`, { force: true });
  }
}
