import { execFile, spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { relative, resolve } from "node:path";

import {
  clearDerivedFileChurn,
  fillIngestedChurnGaps,
  getMeta,
  mergeFileChurnForPaths,
  META_CHURN_CONFIG_FINGERPRINT,
  META_CHURN_INDEXED_COMMIT,
  pruneFileChurnOrphans,
  replaceFileChurn,
  setMeta,
} from "../db";
import type { FileChurnRow } from "../db";
import { createDiskSpelling, foldPath } from "../disk-spelling";
import {
  getChurnFilePath,
  getChurnHalfLifeDays,
  getChurnSince,
  getProjectRoot,
} from "../runtime";
import type { CodemapDatabase } from "../sqlite-db";
import { gitSpawnEnv } from "./audit-worktree";
import { ingestChurnFromConfigPath } from "./ingest-churn-run";

export const DEFAULT_CHURN_HALF_LIFE_DAYS = 90;
const MIN_COMMITS_FOR_TREND = 4;
const TREND_ACCELERATING_RATIO = 0.6;
const TREND_COOLING_RATIO = 0.4;

type GitWorkTreeProbe =
  | { kind: "worktree"; root: string }
  /** Git ran and said this is not a work tree: no later pass can recompute. */
  | { kind: "not-a-repository" }
  /** Git could not answer (missing binary, dubious ownership, corrupt `.git`). */
  | { kind: "unavailable"; detail: string };

/**
 * Ask Git whether `projectRoot` belongs to a work tree.
 *
 * The three answers are not interchangeable. Only `not-a-repository` proves no
 * later pass can reproduce a derived row. `unavailable` may be transient (a
 * missing `git` binary, a `safe.directory` / dubious-ownership refusal, an
 * unreadable `.git`), so callers keep derived rows for it — the same rule the
 * `git log` failure branch follows.
 */
function probeGitWorkTree(projectRoot: string): GitWorkTreeProbe {
  const r = spawnSync("git", ["rev-parse", "--show-toplevel"], {
    cwd: projectRoot,
    env: gitSpawnEnv(),
    encoding: "utf-8",
  });
  const top = r.stdout?.trim() ?? "";
  if (r.status === 0 && top.length > 0) return { kind: "worktree", root: top };
  const stderr = r.stderr?.trim() ?? "";
  // A linked worktree whose git dir is momentarily unavailable — a pruned
  // `worktrees/<name>`, an unmounted path — reports `not a git repository:
  // <gitdir>` (with a colon and a path). A plain non-repository reports `not a
  // git repository (or any of the parent directories): .git`. Only the second
  // proves no later pass can recompute the rows, so the first stays
  // `unavailable` and the derived rows survive.
  if (/not a git repository:\s*\S/.test(stderr)) {
    return { kind: "unavailable", detail: stderr };
  }
  if (
    stderr.includes("not a git repository") ||
    stderr.includes("this operation must be run in a work tree")
  ) {
    return { kind: "not-a-repository" };
  }
  const detail = r.error?.message || stderr || "git rev-parse failed";
  return { kind: "unavailable", detail };
}

function toPosix(p: string): string {
  return p.split("\\").join("/");
}

function resolveRealPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

/** Map a git path (repo-relative) to an indexed `files.path` under `projectRoot`. */
function indexedPathFromGit(
  gitPath: string,
  projectPrefix: string,
): string | null {
  const p = toPosix(gitPath);
  if (projectPrefix === "") return p;
  const prefix = `${projectPrefix}/`;
  if (!p.startsWith(prefix)) return null;
  return p.slice(prefix.length);
}

function indexedToGitPath(filePath: string, projectPrefix: string): string {
  if (projectPrefix === "" || projectPrefix === ".") return filePath;
  return `${projectPrefix}/${filePath}`;
}

export type ChurnTrend = "accelerating" | "stable" | "cooling";

export type ChurnRefreshMode = "full" | "incremental" | "idle" | "deletions";

export interface ChurnRefreshOptions {
  quiet?: boolean;
  projectRoot?: string;
  halfLifeDays?: number;
  since?: string | null;
  churnFile?: string | null;
  mode?: ChurnRefreshMode;
  /**
   * Files written since the last refresh; `undefined` when that isn't known.
   * Only with it can a refresh leave out what no new commit touched.
   */
  changedPaths?: string[];
  /** What {@link readChurnHistoryAhead} read for this refresh. */
  history?: ChurnHistory | undefined;
}

export interface ChurnIngestResult {
  ok: boolean;
  rowCount: number;
  elapsedMs: number;
  /** User/agent-readable skip reason (non-git, git error, idle cache hit). */
  reason?: string;
}

interface ChurnAcc {
  commit_count: number;
  weighted_commits: number;
  recent_weighted: number;
  older_weighted: number;
  lines_added: number;
  lines_removed: number;
  last_commit_at: string | null;
  last_commit_ts: number;
}

/**
 * Classify churn trend from recency-split weighted commit mass.
 * Recent window = commits within `halfLifeDays / 2`; older = the rest.
 */
export function computeChurnTrend(
  acc: Pick<ChurnAcc, "commit_count" | "recent_weighted" | "older_weighted">,
): ChurnTrend | null {
  if (acc.commit_count < MIN_COMMITS_FOR_TREND) return null;
  const total = acc.recent_weighted + acc.older_weighted;
  if (total <= 0) return null;
  const ratio = acc.recent_weighted / total;
  if (ratio >= TREND_ACCELERATING_RATIO) return "accelerating";
  if (ratio <= TREND_COOLING_RATIO) return "cooling";
  return "stable";
}

function accsToRows(
  byFile: Map<string, ChurnAcc>,
  computedAt: string,
): FileChurnRow[] {
  return [...byFile.entries()].map(([file_path, a]) => ({
    file_path,
    commit_count: a.commit_count,
    weighted_commits: Math.round(a.weighted_commits * 1000) / 1000,
    lines_added: a.lines_added,
    lines_removed: a.lines_removed,
    last_commit_at: a.last_commit_at,
    churn_trend: computeChurnTrend(a),
    computed_at: computedAt,
  }));
}

function parseGitNumstatLog(
  stdout: string,
  options: {
    indexedPaths: Set<string>;
    projectPrefix: string;
    halfLife: number;
    scopeFilter?: Set<string>;
    /** Folded to indexed path, where the disk ignores case. */
    respelled?: ReadonlyMap<string, string>;
  },
): Map<string, ChurnAcc> {
  const nowSec = Math.floor(Date.now() / 1000);
  const recentWindowDays = options.halfLife / 2;
  const byFile = new Map<string, ChurnAcc>();
  let commitTs = 0;

  for (const line of stdout.split("\n")) {
    if (line.startsWith("COMMIT ")) {
      const parts = line.split(" ");
      commitTs = Number(parts[2] ?? 0);
      continue;
    }
    if (!line.trim() || commitTs <= 0) continue;
    const tab = line.indexOf("\t");
    if (tab < 0) continue;
    const rest = line.slice(tab + 1);
    const tab2 = rest.indexOf("\t");
    if (tab2 < 0) continue;
    const addedRaw = line.slice(0, tab);
    const removedRaw = rest.slice(0, tab2);
    const gitPath = rest.slice(tab2 + 1);
    if (addedRaw === "-" || removedRaw === "-") continue;

    const listedPath = indexedPathFromGit(gitPath, options.projectPrefix);
    const filePath =
      listedPath &&
      (options.respelled?.get(foldPath(listedPath)) ?? listedPath);
    if (!filePath || !options.indexedPaths.has(filePath)) continue;
    if (options.scopeFilter && !options.scopeFilter.has(filePath)) continue;

    const added = Number(addedRaw) || 0;
    const removed = Number(removedRaw) || 0;
    const ageDays = Math.max(0, (nowSec - commitTs) / 86_400);
    const weight = 0.5 ** (ageDays / options.halfLife);

    let acc = byFile.get(filePath);
    if (!acc) {
      acc = {
        commit_count: 0,
        weighted_commits: 0,
        recent_weighted: 0,
        older_weighted: 0,
        lines_added: 0,
        lines_removed: 0,
        last_commit_at: null,
        last_commit_ts: 0,
      };
      byFile.set(filePath, acc);
    }
    acc.commit_count += 1;
    acc.weighted_commits += weight;
    if (ageDays <= recentWindowDays) {
      acc.recent_weighted += weight;
    } else {
      acc.older_weighted += weight;
    }
    acc.lines_added += added;
    acc.lines_removed += removed;
    if (commitTs >= acc.last_commit_ts) {
      acc.last_commit_ts = commitTs;
      acc.last_commit_at = new Date(commitTs * 1000).toISOString();
    }
  }
  return byFile;
}

function countFileChurn(db: CodemapDatabase): number {
  return (
    db.query<{ n: number }>("SELECT COUNT(*) AS n FROM file_churn").get()?.n ??
    0
  );
}

const resolveGitHead = (projectRoot: string): string | null =>
  revParse(projectRoot, "HEAD");

const resolveCommit = (projectRoot: string, ref: string): string | null =>
  revParse(projectRoot, "--verify", "--end-of-options", `${ref}^{commit}`);

function revParse(projectRoot: string, ...args: string[]): string | null {
  const r = spawnSync("git", ["rev-parse", ...args], {
    cwd: projectRoot,
    env: gitSpawnEnv(),
  });
  if (r.status !== 0) return null;
  const commit = r.stdout.toString().trim();
  return commit.length > 0 ? commit : null;
}

export function churnConfigFingerprint(
  halfLifeDays: number,
  since: string | null,
): string {
  return `${halfLifeDays}|${since ?? ""}`;
}

/** `head` is from before the log: a commit in the meantime counts as new. */
function stampChurnMeta(
  db: CodemapDatabase,
  head: string | null,
  halfLifeDays: number,
  since: string | null,
): void {
  if (head) setMeta(db, META_CHURN_INDEXED_COMMIT, head);
  setMeta(
    db,
    META_CHURN_CONFIG_FINGERPRINT,
    churnConfigFingerprint(halfLifeDays, since),
  );
}

function canIdleSkipChurn(
  db: CodemapDatabase,
  head: string | null,
  prevHead: string | null,
  halfLifeDays: number,
  since: string | null,
): boolean {
  if (!head || !prevHead || head !== prevHead) return false;
  if (countFileChurn(db) === 0) return false;
  const fp = churnConfigFingerprint(halfLifeDays, since);
  return getMeta(db, META_CHURN_CONFIG_FINGERPRINT) === fp;
}

function tryConfigChurnFallback(
  db: CodemapDatabase,
  projectRoot: string,
  quiet: boolean,
  finish: (partial: Omit<ChurnIngestResult, "elapsedMs">) => ChurnIngestResult,
  churnFile: string | null,
): ChurnIngestResult | null {
  if (!churnFile) return null;
  const loaded = ingestChurnFromConfigPath(db, {
    projectRoot,
    churnFile,
  });
  if (!loaded || !loaded.ok) return null;
  if (!quiet) {
    console.error(
      `[churn] file_churn loaded from config churn.file: ${loaded.ingested} files`,
    );
  }
  return finish({ ok: true, rowCount: countFileChurn(db) });
}

function optionalRuntimeChurnFile(): string | null {
  try {
    return getChurnFilePath();
  } catch {
    return null;
  }
}

/**
 * Git compares every changed file of every commit with every path: with 500
 * paths and 22,000 commits that takes as long as the whole history does.
 */
const MAX_SCOPED_LOG_PATHS = 500;

const MAX_CHURN_AGE_MS = 7 * 86_400_000;

/**
 * `git log --numstat` over the project pathspec (or `scopePaths`). With many `scopePaths` it also returns
 * other files.
 */
function runGitNumstatLog(
  gitRootRaw: string,
  projectPrefix: string,
  range: string,
  scopePaths?: string[],
  ignoresCase = false,
): GitLog {
  const pathspecs =
    scopePaths === undefined || scopePaths.length > MAX_SCOPED_LOG_PATHS
      ? [projectPathspec(projectPrefix)]
      : scopePaths.flatMap((path) => {
          const gitPath = indexedToGitPath(path, projectPrefix);
          if (!ignoresCase) return [`:(literal)${gitPath}`];
          // Git can hold an accent in another form than the disk.
          const forms = new Set([
            gitPath,
            gitPath.normalize("NFC"),
            gitPath.normalize("NFD"),
          ]);
          return [...forms].map((form) => `:(icase,literal)${form}`);
        });
  return runGitLog(gitRootRaw, pathspecs, numstatArgs(range));
}

function numstatArgs(range: string): string[] {
  return ["--numstat", "--format=COMMIT %H %ct", range];
}

function churnRange(since: string | null, head: string): string {
  return since ? `${since}..${head}` : head;
}

function projectPathspec(projectPrefix: string): string {
  return projectPrefix === "" ? "." : `:(literal)${projectPrefix}`;
}

function gitLogArgs(args: string[]): string[] {
  return [
    "-c",
    "core.quotepath=off",
    "log",
    // A log of a few paths can't tell a rename from a new file. All logs have
    // to count it the same way.
    "--no-renames",
    // Without it Git skips the side of a merge that ended with the same files.
    "--full-history",
    ...args,
    // Windows allows 32,767 characters in a command.
    "--stdin",
  ];
}

function gitLogInput(pathspecs: string[]): string {
  return ["--", ...pathspecs, ""].join("\n");
}

const MAX_LOG_BYTES = 64 * 1024 * 1024;

type GitLog = { ok: true; stdout: string } | { ok: false; stderr: string };

function runGitLog(cwd: string, pathspecs: string[], args: string[]): GitLog {
  const log = spawnSync("git", gitLogArgs(args), {
    cwd,
    env: gitSpawnEnv(),
    encoding: "utf-8",
    input: gitLogInput(pathspecs),
    maxBuffer: MAX_LOG_BYTES,
  });
  if (log.status !== 0) {
    return { ok: false, stderr: log.stderr?.toString().trim() || "unknown" };
  }
  return { ok: true, stdout: log.stdout };
}

/** The whole history of the project's files, up to one commit. */
export interface ChurnHistory {
  gitRoot: string;
  head: string;
  /** The commit that `churn.since` named: a branch or a tag can move. */
  since: string | null;
  log: GitLog;
}

/**
 * Reads the history that a full refresh needs, while the caller indexes the
 * files. `undefined` when Git can't: the refresh then asks again and reports it.
 * Only a history that is too long is not read twice.
 */
export function readChurnHistoryAhead(options: {
  projectRoot: string;
  head: string;
  since: string | null;
}): { result: Promise<ChurnHistory | undefined>; cancel: () => void } {
  const projectRoot = resolveRealPath(resolve(options.projectRoot));
  const { head } = options;
  const ref = options.since?.trim();
  const since = ref ? resolveCommit(projectRoot, ref) : null;
  const probe = probeGitWorkTree(projectRoot);
  if (probe.kind !== "worktree" || (ref && since === null)) {
    return { result: Promise.resolve(undefined), cancel: () => {} };
  }
  const gitRoot = probe.root;
  let cancel = () => {};
  const result = new Promise<ChurnHistory | undefined>((done) => {
    const log = execFile(
      "git",
      gitLogArgs(numstatArgs(churnRange(since, head))),
      {
        cwd: gitRoot,
        env: gitSpawnEnv(),
        encoding: "utf-8",
        maxBuffer: MAX_LOG_BYTES,
      },
      (error, stdout) => {
        const log = error
          ? // A log that is read at the end says the same.
            ({ ok: false, stderr: "unknown" } as const)
          : ({ ok: true, stdout } as const);
        const isTooLong = error?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
        done(log.ok || isTooLong ? { gitRoot, head, since, log } : undefined);
      },
    );
    // Git that ends early closes its input, and its exit code tells the rest.
    log.stdin?.on("error", () => {});
    log.stdin?.end(
      gitLogInput([projectPathspec(projectPrefixIn(gitRoot, projectRoot))]),
    );
    cancel = () => log.kill();
  });
  return { result, cancel };
}

function projectPrefixIn(gitRoot: string, projectRoot: string): string {
  return toPosix(relative(resolveRealPath(gitRoot), projectRoot));
}

/**
 * The indexed files that a commit since the last refresh touched, also a commit
 * that is gone (branch switch, amend, rebase). `undefined` when only the whole
 * history can tell.
 */
function pathsOfNewCommits(
  db: CodemapDatabase,
  projectRoot: string,
  prevHead: string | null,
  head: string | null,
): string[] | undefined {
  if (!prevHead || !head) return undefined;
  const { oldest, others } = db
    .query<{ oldest: string | null; others: number }>(
      `SELECT MIN(computed_at) AS oldest, COUNT(*) FILTER (WHERE source = 'config') AS others
       FROM file_churn WHERE source <> 'manual'`,
    )
    .get()!;
  if (others > 0 || oldest === null) return undefined;
  // The weight of a commit goes down with its age, also in untouched files.
  if (Date.now() - Date.parse(oldest) > MAX_CHURN_AGE_MS) return undefined;
  if (prevHead === head) return [];

  const probe = probeGitWorkTree(projectRoot);
  if (probe.kind !== "worktree") return undefined;
  const projectPrefix = projectPrefixIn(
    probe.root,
    resolveRealPath(projectRoot),
  );
  const log = runGitLog(
    probe.root,
    [projectPathspec(projectPrefix)],
    ["--name-only", "--format=", `${prevHead}...${head}`],
  );
  if (!log.ok) return undefined;

  const names = db.query<{ path: string }>("SELECT path FROM files").all();
  const fold =
    createDiskSpelling(projectRoot) === undefined
      ? (path: string) => path
      : foldPath;
  const indexed = new Map(names.map(({ path }) => [fold(path), path]));
  const touched = new Set<string>();
  for (const line of log.stdout.split("\n")) {
    const path = line && indexedPathFromGit(line, projectPrefix);
    const spelled = path && indexed.get(fold(path));
    if (spelled) touched.add(spelled);
  }
  return [...touched];
}

/**
 * Populate `file_churn` from `git log --numstat` scoped to indexed paths.
 */
export function ingestFileChurnFromGit(
  db: CodemapDatabase,
  options: {
    projectRoot: string;
    halfLifeDays?: number;
    since?: string | null;
    churnFile?: string | null;
    quiet?: boolean;
    /** When set, only these indexed paths are recomputed (merge, not full replace). */
    scopePaths?: string[];
    /** The commit that `scopePaths` was made for. */
    head?: string | null;
    /**
     * The refresh this call belongs to. Only `full` recomputed every derived
     * row, so only `full` may clear them (see the not-a-repository branch).
     * Defaults to `full` for direct callers.
     */
    mode?: ChurnRefreshMode;
    history?: ChurnHistory | undefined;
  },
): ChurnIngestResult {
  const t0 = performance.now();
  const projectRoot = resolveRealPath(resolve(options.projectRoot));
  const halfLife = options.halfLifeDays ?? DEFAULT_CHURN_HALF_LIFE_DAYS;
  const since = options.since?.trim() || null;
  const quiet = options.quiet ?? false;
  const scopePaths = options.scopePaths;
  const churnFile =
    options.churnFile === undefined
      ? optionalRuntimeChurnFile()
      : options.churnFile;
  const mode = options.mode ?? "full";
  const merge = scopePaths !== undefined && scopePaths.length > 0;

  const finish = (
    partial: Omit<ChurnIngestResult, "elapsedMs">,
  ): ChurnIngestResult => ({
    ...partial,
    elapsedMs: Math.round(performance.now() - t0),
  });

  const { history } = options;
  const probe: GitWorkTreeProbe = history
    ? { kind: "worktree", root: history.gitRoot }
    : probeGitWorkTree(projectRoot);
  if (probe.kind !== "worktree") {
    const reason =
      probe.kind === "not-a-repository"
        ? "skipped: not a git repository"
        : `skipped: git unavailable (${probe.detail})`;
    if (!quiet) console.error(`[churn] ${reason}`);
    const fallback = tryConfigChurnFallback(
      db,
      projectRoot,
      quiet,
      finish,
      churnFile,
    );
    if (fallback) return fallback;
    // Genuinely not a Git work tree: no later pass can reproduce the rows a
    // Git-backed pass wrote, and a removed `churn.file` leaves its config rows
    // unreachable the same way. A full refresh therefore clears every derived
    // row (git AND config) instead of feeding stale churn forever; preserved
    // manual rows then fill the gaps below. Two limits: a Git that merely could
    // not answer (missing binary, dubious ownership, unreadable `.git`) keeps
    // the derived rows, because that loss may be transient, exactly like a
    // failed `git log`; and only a full refresh clears anything at all — an
    // idle, deletion-only or scoped pass never recomputed every config row, so
    // deleting them would drop rows it cannot restore (#398).
    if (probe.kind === "not-a-repository" && !merge && mode === "full") {
      clearDerivedFileChurn(db);
    }
    fillIngestedChurnGaps(db);
    return finish({ ok: false, rowCount: countFileChurn(db), reason });
  }

  const gitRootRaw = probe.root;

  const indexedPaths = new Set(
    db
      .query<{ path: string }>("SELECT path FROM files")
      .all()
      .map((r) => r.path),
  );
  if (indexedPaths.size === 0) {
    // Nothing to derive for an empty index: keep whatever rows survived and
    // let the gap fill (which filters to indexed paths) decide visibility.
    fillIngestedChurnGaps(db);
    return finish({ ok: true, rowCount: countFileChurn(db) });
  }

  const projectPrefix = projectPrefixIn(gitRootRaw, projectRoot);

  const head = options.head ?? resolveGitHead(projectRoot);
  const scopeFilter = merge && scopePaths ? new Set(scopePaths) : undefined;
  const ignoresCase = createDiskSpelling(projectRoot) !== undefined;
  const isCurrent =
    !merge &&
    history?.head === head &&
    history?.since === (since ? resolveCommit(projectRoot, since) : null);
  const log = isCurrent
    ? history.log
    : runGitNumstatLog(
        gitRootRaw,
        projectPrefix,
        churnRange(since, "HEAD"),
        merge ? scopePaths : undefined,
        ignoresCase,
      );
  if (!log.ok) {
    const reason = `skipped: git log failed (${log.stderr})`;
    if (!quiet) console.error(`[churn] ${reason}`);
    const fallback = tryConfigChurnFallback(
      db,
      projectRoot,
      quiet,
      finish,
      churnFile,
    );
    if (fallback) return fallback;
    // Unusable history this pass: keep existing derived rows (a transient git
    // error must not wipe them) and let the preserved manual rows fill only the
    // gaps — they never replace a derived row that survived.
    fillIngestedChurnGaps(db);
    return finish({ ok: false, rowCount: countFileChurn(db), reason });
  }

  const computedAt = new Date().toISOString();
  const byFile = parseGitNumstatLog(log.stdout, {
    indexedPaths,
    projectPrefix,
    halfLife,
    scopeFilter,
    respelled: ignoresCase
      ? new Map([...indexedPaths].map((path) => [foldPath(path), path]))
      : undefined,
  });
  const rows = accsToRows(byFile, computedAt);

  if (merge && scopePaths) {
    mergeFileChurnForPaths(db, rows, scopePaths, "git");
    pruneFileChurnOrphans(db);
  } else {
    replaceFileChurn(db, rows, "git");
  }

  const rowCount = countFileChurn(db);
  if (!quiet && rows.length > 0) {
    console.error(
      `[churn] file_churn ${merge ? "merged" : "populated"}: ${rows.length} files (${rowCount} total)`,
    );
  }
  stampChurnMeta(db, head, halfLife, since);
  return finish({ ok: true, rowCount });
}

/** Index-time churn refresh — git-native with config JSON fallback. */
export function refreshFileChurn(
  db: CodemapDatabase,
  options?: ChurnRefreshOptions,
): ChurnIngestResult {
  const t0 = performance.now();
  const quiet = options?.quiet ?? false;
  const mode = options?.mode ?? "full";
  const projectRoot = options?.projectRoot ?? getProjectRoot();
  const halfLifeDays = options?.halfLifeDays ?? getChurnHalfLifeDays();
  const since = options?.since !== undefined ? options.since : getChurnSince();

  let configChurnFile =
    options?.churnFile === undefined
      ? optionalRuntimeChurnFile()
      : options.churnFile;
  let configFailure: string | null = null;
  if (configChurnFile) {
    const loaded = ingestChurnFromConfigPath(db, {
      projectRoot,
      churnFile: configChurnFile,
    });
    if (!loaded?.ok) {
      const reason = loaded?.error ?? "config churn.file ingest failed";
      if (!quiet) console.error(`[churn] ${reason}`);
      // A file that loads but matches no indexed path (narrowed `include`, thin
      // index) is not broken: it still applies once the paths are back in scope.
      // Only a full refresh may act on a broken one — a scoped, incremental or
      // idle pass never recomputed every config row.
      if (mode !== "full" || loaded?.cause === "no-indexed-rows") {
        fillIngestedChurnGaps(db);
        return {
          ok: false,
          rowCount: countFileChurn(db),
          elapsedMs: Math.round(performance.now() - t0),
          reason,
        };
      }
      // A file that cannot be read or parsed can never supply its rows again, so
      // a full refresh drops the stale `config` rows and lets preserved manual
      // rows fill the gaps. It then still reaches the work-tree probe below —
      // a checkout that is genuinely not a Git work tree cannot reproduce its
      // stale `git` rows either (#398) — with the broken file excluded from the
      // git fallback, which would only fail again.
      db.run("DELETE FROM file_churn WHERE source = 'config'");
      configFailure = reason;
      configChurnFile = null;
    } else {
      if (!quiet) {
        console.error(
          `[churn] file_churn loaded from config churn.file: ${loaded.ingested} files`,
        );
      }
      return {
        ok: true,
        rowCount: countFileChurn(db),
        elapsedMs: Math.round(performance.now() - t0),
        reason: "config churn.file",
      };
    }
  }

  /** Report a broken `churn.file` alongside whatever the git pass managed. */
  const finish = (result: ChurnIngestResult): ChurnIngestResult => {
    if (!configFailure) return result;
    // Still `ok: false`: the configured source is unusable, so the next pass
    // must retry it instead of trusting the churn fingerprint.
    return {
      ok: false,
      rowCount: result.rowCount,
      elapsedMs: Math.round(performance.now() - t0),
      reason: result.reason
        ? `${configFailure}; ${result.reason}`
        : configFailure,
    };
  };

  const head = resolveGitHead(projectRoot);
  const prevHead = getMeta(db, META_CHURN_INDEXED_COMMIT) ?? null;

  if (
    mode === "idle" &&
    canIdleSkipChurn(db, head, prevHead, halfLifeDays, since ?? null)
  ) {
    const rowCount = countFileChurn(db);
    return {
      ok: true,
      rowCount,
      elapsedMs: Math.round(performance.now() - t0),
      reason: "skipped: HEAD unchanged",
    };
  }

  const fp = churnConfigFingerprint(halfLifeDays, since ?? null);
  const storedFp = getMeta(db, META_CHURN_CONFIG_FINGERPRINT);
  if (mode === "deletions" && (storedFp === undefined || storedFp === fp)) {
    const rowCount = countFileChurn(db);
    stampChurnMeta(db, head, halfLifeDays, since ?? null);
    return {
      ok: true,
      rowCount,
      elapsedMs: Math.round(performance.now() - t0),
      reason: "deletions: churn pruned via CASCADE",
    };
  }

  const base = {
    projectRoot,
    halfLifeDays,
    since: since ?? null,
    churnFile: configChurnFile,
    quiet,
    mode,
    head,
    history: options?.history,
  };

  if (
    mode === "incremental" &&
    options?.changedPaths &&
    options.changedPaths.length > 0 &&
    storedFp === fp
  ) {
    return finish(
      ingestFileChurnFromGit(db, {
        ...base,
        scopePaths: options.changedPaths,
      }),
    );
  }

  // `since` can move with HEAD (`HEAD~200`), and then every count changes.
  if (options?.changedPaths !== undefined && storedFp === fp && !since) {
    const touched = pathsOfNewCommits(db, projectRoot, prevHead, head);
    if (touched !== undefined) {
      const scopePaths = [...new Set([...options.changedPaths, ...touched])];
      if (scopePaths.length > 0) {
        return finish(ingestFileChurnFromGit(db, { ...base, scopePaths }));
      }
      stampChurnMeta(db, head, halfLifeDays, since ?? null);
      return finish({
        ok: true,
        rowCount: countFileChurn(db),
        elapsedMs: Math.round(performance.now() - t0),
        reason: "no commit touched an indexed file",
      });
    }
  }

  return finish(ingestFileChurnFromGit(db, base));
}
