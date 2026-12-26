import { statSync } from "node:fs";

import { ensureStateConfig } from "../application/state-config";
import {
  ensureStateGitignore,
  resolveStateDir,
  writeToStateDir,
} from "../application/state-dir";
import { loadUserConfig, resolveCodemapConfig } from "../config";
import type { CodemapUserConfig } from "../config";
import { canonicalFsPath } from "../path-containment";
import { configureResolver } from "../resolver";
import {
  getProjectRoot,
  getStateDir,
  getTsconfigPath,
  initCodemap,
  isEphemeralMode,
} from "../runtime";

export interface BootstrapCodemapOpts {
  root: string;
  configFile: string | undefined;
  stateDir?: string | undefined;
  /** CLI `--with-fts`; `undefined` defers to `.codemap/config.ts` `fts5`. */
  fts5Cli?: boolean | undefined;
  /** CLI `--with-clones`; `undefined` defers to config `clones.enabled`. */
  clonesCli?: boolean | undefined;
  churnLinesCli?: boolean | undefined;
  /** CLI `--churn-since <ref>`; overrides config `churn.since`. */
  churnSinceCli?: string | undefined;
  ephemeral?: boolean | undefined;
  readOnly?: boolean | undefined;
  userConfig?: CodemapUserConfig | undefined;
}

export async function bootstrapCodemap(
  opts: BootstrapCodemapOpts,
): Promise<void> {
  // Reconcile state-dir BEFORE config load so a freshly-created
  // <state-dir>/config.json from `ensureStateConfig` doesn't miss a
  // first-run consumer's read.
  // Canonical spellings up front so the sanity check below compares like with
  // like on symlinked roots.
  const root = canonicalFsPath(opts.root);
  assertProjectFolderExists(root);
  const stateDir = canonicalFsPath(
    resolveStateDir({ root, cliFlag: opts.stateDir }),
  );
  const ephemeral = opts.ephemeral === true || isEphemeralMode();

  if (!ephemeral && opts.readOnly !== true) {
    writeToStateDir(stateDir, () => ensureStateGitignore(stateDir));
    await ensureStateConfig(stateDir);
  }
  const user =
    opts.userConfig ??
    (await loadUserConfig(root, opts.configFile, { stateDir }));
  initCodemap(
    resolveCodemapConfig(root, user, {
      stateDir,
      configFile: opts.configFile,
      fts5Cli: opts.fts5Cli,
      clonesCli: opts.clonesCli,
      churnLinesCli: opts.churnLinesCli,
      churnSinceCli: opts.churnSinceCli,
      ephemeral,
    }),
  );
  configureResolver(getProjectRoot(), getTsconfigPath());
  if (getStateDir() !== stateDir) {
    throw new Error(
      `bootstrap: state-dir mismatch (resolved ${stateDir}, runtime got ${getStateDir()})`,
    );
  }
}

export function assertProjectFolderExists(root: string): void {
  const stat = statSync(root, { throwIfNoEntry: false });
  if (stat === undefined) {
    throw new Error(`Codemap: project folder ${root} does not exist.`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`Codemap: project folder ${root} is not a folder.`);
  }
}
