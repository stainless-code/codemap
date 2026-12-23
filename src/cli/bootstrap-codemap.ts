import { ensureStateConfig } from "../application/state-config";
import {
  ensureStateGitignore,
  resolveStateDir,
  writeToStateDir,
} from "../application/state-dir";
import { loadUserConfig, resolveCodemapConfig } from "../config";
import { canonicalFsPath } from "../path-containment";
import { configureResolver } from "../resolver";
import {
  getProjectRoot,
  getStateDir,
  getTsconfigPath,
  initCodemap,
  isEphemeralMode,
} from "../runtime";

/**
 * Per-command bootstrap: resolve the state-dir, run the self-healing
 * reconcilers (D11) unless the caller is read-only, load user config, init
 * runtime singletons, configure the resolver. Adding a new self-healing file
 * is a one-line addition after `ensureStateConfig` below.
 */
export interface BootstrapCodemapOpts {
  root: string;
  configFile: string | undefined;
  stateDir?: string | undefined;
  /** CLI `--with-fts`; `undefined` defers to `.codemap/config.ts` `fts5`. */
  fts5Cli?: boolean | undefined;
  /** CLI `--with-clones`; `undefined` defers to config `clones.enabled`. */
  clonesCli?: boolean | undefined;
  /** CLI `--churn-since <ref>`; overrides config `churn.since`. */
  churnSinceCli?: string | undefined;
  /**
   * `--ephemeral` (or `createCodemap({ ephemeral: true })`): index and query in
   * an in-memory database. Skips the self-healing state-dir reconcilers so
   * nothing under `<state-dir>` is created or rewritten.
   */
  ephemeral?: boolean | undefined;
  /**
   * Skip the state-dir write reconcilers ({@link ensureStateGitignore},
   * {@link ensureStateConfig}). Set by a command that promises to write
   * nothing: repairing `.codemap/` first would fail on a read-only mount
   * before the run ever reads the index.
   */
  readOnly?: boolean | undefined;
}

export async function bootstrapCodemap(
  opts: BootstrapCodemapOpts,
): Promise<void> {
  // Reconcile state-dir BEFORE config load so a freshly-created
  // <state-dir>/config.json from `ensureStateConfig` doesn't miss a
  // first-run consumer's read. State-dir is resolved upfront via the
  // same precedence config will use.
  // Canonical spellings up front so the sanity check below compares like with
  // like on symlinked roots (resolveCodemapConfig canonicalizes too).
  const root = canonicalFsPath(opts.root);
  const stateDir = canonicalFsPath(
    resolveStateDir({ root, cliFlag: opts.stateDir }),
  );
  // Ephemeral never reverts: a re-bootstrap without the flag keeps the mode
  // this process is already in instead of silently opening the on-disk index.
  const ephemeral = opts.ephemeral === true || isEphemeralMode();

  // Ephemeral runs write nothing, so both reconcilers (which create
  // `<state-dir>/`, write `.gitignore`, and rewrite drifted `config.json`) are
  // skipped. Config is still read from the state dir — reads are side-effect free.
  // A read-only command (`readOnly`) skips them for the same reason.
  if (!ephemeral && opts.readOnly !== true) {
    writeToStateDir(stateDir, () => {
      ensureStateGitignore(stateDir);
      ensureStateConfig(stateDir);
    });
  }
  const user = await loadUserConfig(root, opts.configFile, { stateDir });
  initCodemap(
    resolveCodemapConfig(root, user, {
      stateDir,
      fts5Cli: opts.fts5Cli,
      clonesCli: opts.clonesCli,
      churnSinceCli: opts.churnSinceCli,
      ephemeral,
    }),
  );
  configureResolver(getProjectRoot(), getTsconfigPath());
  // Sanity: getStateDir() must mirror what we passed into resolveCodemapConfig.
  if (getStateDir() !== stateDir) {
    throw new Error(
      `bootstrap: state-dir mismatch (resolved ${stateDir}, runtime got ${getStateDir()})`,
    );
  }
}
