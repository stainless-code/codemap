import { resolveCodemapConfig } from "../config";
import type { CodemapUserConfig } from "../config";
import { clearFileChurn } from "../db";
import type { CodemapDatabase } from "../db";
import type { PathRemap } from "../path-containment";
import { createModuleResolver } from "../resolver";
import { getCodemapConfig } from "../runtime";
import { openCodemapDatabase } from "../sqlite-db";
import {
  warnUnwrittenFiles,
  withWorktreeSnapshot,
  worktreeDatabasePath,
} from "./base-cache";
import type { PopulateOpts, WorktreeError } from "./base-cache";
import { compareIndex, copyIndex, removeIndex } from "./index-copy";
import type { IndexContext } from "./index-engine";
import { computeIndexFingerprint } from "./index-fingerprint";
import { runCodemapIndex } from "./run-index";

const indexCommitWith =
  (userConfig: CodemapUserConfig) =>
  async (
    worktreePath: string,
    commit: string,
    remapPrefixes: readonly PathRemap[],
  ): Promise<void> => {
    const config = resolveCodemapConfig(worktreePath, userConfig);
    const { root, databasePath: projectIndex } = getCodemapConfig();
    const context: IndexContext = {
      config,
      resolver: createModuleResolver(config.root, config.tsconfigPath, {
        remapPrefixes,
      }),
      isExtractedCommit: true,
    };
    const databasePath = worktreeDatabasePath(worktreePath);
    const fit = compareIndex(projectIndex, {
      config,
      commit,
      gitFolder: root,
    });
    const isCopy = "changedFiles" in fit;
    if (isCopy) copyIndex(projectIndex, databasePath);
    else removeIndex(databasePath);
    const db = openCodemapDatabase(databasePath);
    try {
      if (isCopy) clearFileChurn(db);
      const mode = isCopy ? "incremental" : "full";
      await runCodemapIndex(db, { mode, quiet: true, commit }, context);
    } finally {
      db.close();
    }
  };

const hasTextGate = ({ gates = [] }: CodemapUserConfig): boolean =>
  gates.some(
    ({ scope, params }) => scope === "introduced" && params?.text !== undefined,
  );

export function withBaseIndex<T>(
  {
    sha,
    userConfig,
    withAllFiles,
  }: Pick<PopulateOpts, "sha" | "withAllFiles"> & {
    userConfig: CodemapUserConfig;
  },
  read: (
    db: CodemapDatabase,
    root: string,
    databasePath: string,
    unwritten: readonly string[],
  ) => T | Promise<T>,
): Promise<T | WorktreeError> {
  const indexed = getCodemapConfig();
  return withWorktreeSnapshot(
    {
      projectRoot: indexed.root,
      stateDir: indexed.stateDir,
      sha,
      settings: JSON.stringify([
        computeIndexFingerprint(indexed, sha, {
          fingerprint: "",
          installed: "",
        }),
        indexed.clones,
      ]),
      userConfig,
      withAllFiles: withAllFiles || hasTextGate(userConfig),
      reindex: indexCommitWith(userConfig),
    },
    async (entry) => {
      warnUnwrittenFiles(entry.unwritten);
      const db = openCodemapDatabase(entry.dbPath);
      try {
        db.run("PRAGMA query_only = 1");
        return await read(
          db,
          entry.worktreePath,
          entry.dbPath,
          entry.unwritten,
        );
      } finally {
        db.close();
      }
    },
  );
}
