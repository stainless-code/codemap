import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";

import { resolveCodemapConfig } from "../config";
import type { CodemapUserConfig } from "../config";
import { clearRecordedData } from "../db";
import type { CodemapDatabase } from "../db";
import { createModuleResolver } from "../resolver";
import { getCodemapConfig } from "../runtime";
import { openCodemapDatabase } from "../sqlite-db";
import { withWorktreeSnapshot, worktreeDatabasePath } from "./base-cache";
import type { WorktreeError } from "./base-cache";
import { findArchive, mirrorRemaps } from "./base-mirrors";
import type { IndexContext } from "./index-engine";
import { computeIndexFingerprint } from "./index-fingerprint";
import { inspectForArchive } from "./index-inspection";
import type { IndexCheck } from "./index-inspection";
import { runCodemapIndex } from "./run-index";

const indexCommitWith =
  (userConfig: CodemapUserConfig) =>
  async (worktreePath: string, commit: string): Promise<void> => {
    const config = resolveCodemapConfig(worktreePath, userConfig);
    const { root } = getCodemapConfig();
    const archive = findArchive(root, config.root);
    const context: IndexContext = {
      config,
      resolver: createModuleResolver(config.root, config.tsconfigPath, {
        remapPrefixes: mirrorRemaps(root, archive),
      }),
      archive,
    };
    const databasePath = worktreeDatabasePath(worktreePath);
    for (const end of ["", "-wal", "-shm"]) {
      rmSync(`${databasePath}${end}`, { force: true });
    }
    const check = copyProjectIndex(databasePath, context);
    const db = openCodemapDatabase(databasePath);
    try {
      if (check.mode !== "full") clearRecordedData(db);
      await runCodemapIndex(db, { ...check, quiet: true, commit }, context);
    } finally {
      db.close();
    }
  };

function copyProjectIndex(copyPath: string, context: IndexContext): IndexCheck {
  const { databasePath } = getCodemapConfig();
  if (!existsSync(databasePath)) return { mode: "full" };
  const db = openCodemapDatabase(databasePath, true);
  const readVersion = () =>
    db.query<{ data_version: number }>("PRAGMA data_version").get()!
      .data_version;
  try {
    const version = readVersion();
    const check = inspectForArchive(db, context);
    if (check.mode === "full") return check;
    mkdirSync(dirname(copyPath), { recursive: true });
    db.run("VACUUM INTO ?", [copyPath]);
    return readVersion() === version ? check : { mode: check.mode };
  } finally {
    db.close();
  }
}

export function withBaseIndex<T>(
  { sha, userConfig }: { sha: string; userConfig: CodemapUserConfig },
  read: (
    db: CodemapDatabase,
    root: string,
    databasePath: string,
  ) => T | Promise<T>,
): Promise<T | WorktreeError> {
  const indexed = getCodemapConfig();
  return withWorktreeSnapshot(
    {
      projectRoot: indexed.root,
      sha,
      settings: JSON.stringify([
        computeIndexFingerprint(indexed, sha, {
          fingerprint: "",
          installed: "",
        }),
        indexed.clones,
      ]),
      reindex: indexCommitWith(userConfig),
    },
    async (entry) => {
      const db = openCodemapDatabase(entry.dbPath);
      try {
        db.run("PRAGMA query_only = 1");
        return await read(db, entry.worktreePath, entry.dbPath);
      } finally {
        db.close();
      }
    },
  );
}
