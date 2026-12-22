import { spawnSync } from "node:child_process";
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
  restoreLegacyFileChurn,
  setMeta,
} from "../db";
import type { FileChurnRow } from "../db";
import {
  getChurnFilePath,
  getChurnHalfLifeDays,
  getChurnSince,
  getProjectRoot,
} from "../runtime";
import type { CodemapDatabase } from "../sqlite-db";
import { gitSpawnEnv } from "./audit-worktree";
import {
  ingestChurnFromConfigPath,
  previewConfigChurnPaths,
} from "./ingest-churn-run";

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
  changedPaths?: string[];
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

    const filePath = indexedPathFromGit(gitPath, options.projectPrefix);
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

function resolveGitHead(projectRoot: string): string | null {
  const r = spawnSync("git", ["rev-parse", "HEAD"], {
    cwd: projectRoot,
    env: gitSpawnEnv(),
  });
  if (r.status !== 0) return null;
  const head = r.stdout.toString().trim();
  return head.length > 0 ? head : null;
}

export function churnConfigFingerprint(
  halfLifeDays: number,
  since: string | null,
): string {
  return `${halfLifeDays}|${since ?? ""}`;
}

function stampChurnMeta(
  db: CodemapDatabase,
  projectRoot: string,
  halfLifeDays: number,
  since: string | null,
): void {
  const head = resolveGitHead(projectRoot);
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
  return finish({ ok: true, rowCount: loaded.ingested });
}

function optionalRuntimeChurnFile(): string | null {
  try {
    return getChurnFilePath();
  } catch {
    return null;
  }
}

/**
 * `git log --numstat` over the project pathspec (or `scopePaths`), limited to
 * `<since>..HEAD` when `since` is set. Shared by the refresh and by
 * {@link previewDerivedFileChurn}, so the legacy gate judges exactly the rows
 * the refresh would write.
 */
function runGitNumstatLog(
  gitRootRaw: string,
  projectPrefix: string,
  since: string | null,
  scopePaths?: string[],
): { ok: true; stdout: string } | { ok: false; stderr: string } {
  const pathspecArgs =
    scopePaths !== undefined
      ? scopePaths.map((p) => indexedToGitPath(p, projectPrefix))
      : [projectPrefix === "" || projectPrefix === "." ? "." : projectPrefix];
  const logArgs = [
    "log",
    "--numstat",
    "--format=COMMIT %H %ct",
    ...(since ? [`${since}..HEAD`] : []),
    "--",
    ...pathspecArgs,
  ];
  const log = spawnSync("git", logArgs, {
    cwd: gitRootRaw,
    env: gitSpawnEnv(),
    encoding: "utf-8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (log.status !== 0) {
    return { ok: false, stderr: log.stderr?.toString().trim() || "unknown" };
  }
  return { ok: true, stdout: log.stdout };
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
    /**
     * The refresh this call belongs to. Only `full` recomputed every derived
     * row, so only `full` may clear them (see the not-a-repository branch).
     * Defaults to `full` for direct callers.
     */
    mode?: ChurnRefreshMode;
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

  const probe = probeGitWorkTree(projectRoot);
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

  const gitRoot = resolveRealPath(gitRootRaw);
  const projectPrefix = toPosix(relative(gitRoot, projectRoot));

  const scopeFilter = merge && scopePaths ? new Set(scopePaths) : undefined;
  const log = runGitNumstatLog(
    gitRootRaw,
    projectPrefix,
    since,
    merge ? scopePaths : undefined,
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
  stampChurnMeta(db, projectRoot, halfLife, since);
  return finish({ ok: true, rowCount });
}

/**
 * Paths the derived churn refresh of a full rebuild would write, computed
 * without writing anything.
 *
 * A rebuild drops `file_churn`, so a legacy row without provenance is only safe
 * to drop when the refresh that follows the rebuild rewrites a row for its path.
 * "Git could list the path" is not that: a file only staged in Git's index, or a
 * tracked path whose commits all predate `churn.since`, yields no `git log` row
 * at all. This walks the same decision tree as `refreshFileChurn` (config
 * `churn.file` first, then Git) through the same `runGitNumstatLog` /
 * `parseGitNumstatLog` / `previewConfigChurnPaths` code, so the gate and the
 * write cannot disagree.
 *
 * An empty set means no pass can replace anything: a config file that does not
 * load or matches no indexed path, a Git that cannot answer, a failed `git log`,
 * or an empty index. Every path is then unrecomputable, so a legacy row stops
 * the rebuild rather than being guessed at.
 */
export function previewDerivedFileChurn(
  db: CodemapDatabase,
  options: {
    projectRoot: string;
    churnFile?: string | null;
    halfLifeDays?: number;
    since?: string | null;
  },
): Set<string> {
  const projectRoot = resolveRealPath(resolve(options.projectRoot));
  const halfLife = options.halfLifeDays ?? DEFAULT_CHURN_HALF_LIFE_DAYS;
  const since = options.since?.trim() || null;
  const churnFile =
    options.churnFile === undefined
      ? optionalRuntimeChurnFile()
      : options.churnFile;
  const indexedPaths = new Set(
    db
      .query<{ path: string }>("SELECT path FROM files")
      .all()
      .map((r) => r.path),
  );
  if (churnFile) {
    return previewConfigChurnPaths({ projectRoot, churnFile, indexedPaths });
  }
  if (indexedPaths.size === 0) return new Set();
  const probe = probeGitWorkTree(projectRoot);
  if (probe.kind !== "worktree") return new Set();
  const projectPrefix = toPosix(
    relative(resolveRealPath(probe.root), projectRoot),
  );
  const log = runGitNumstatLog(probe.root, projectPrefix, since);
  if (!log.ok) return new Set();
  const byFile = parseGitNumstatLog(log.stdout, {
    indexedPaths,
    projectPrefix,
    halfLife,
  });
  return new Set(
    accsToRows(byFile, new Date().toISOString()).map((r) => r.file_path),
  );
}

/**
 * Index-time churn refresh — git-native with config JSON fallback.
 *
 * Also the point a legacy rebuild's staged churn rejoins the index: if
 * `adoptLegacyIngestedChurn` copied a pre-#380 `file_churn` aside before
 * `dropAll()`, every row this refresh did not replace is promoted to preserved
 * (manual) user data once it returns — see `restoreLegacyFileChurn` (#398).
 */
export function refreshFileChurn(
  db: CodemapDatabase,
  options?: ChurnRefreshOptions,
): ChurnIngestResult {
  const result = refreshThenRestore(db, options);
  // Count after the restoration: a refresh that wrote nothing (an unreadable
  // `churn.file`, a failed `git log`) still promotes the staged legacy rows,
  // and the caller's count must include them (#398).
  return { ...result, rowCount: countFileChurn(db) };
}

/** The refresh itself, with staged-churn restoration on success and failure. */
function refreshThenRestore(
  db: CodemapDatabase,
  options?: ChurnRefreshOptions,
): ChurnIngestResult {
  try {
    return runFileChurnRefresh(db, options);
  } finally {
    // After the derived write, never before: a path the refresh covered must
    // keep the refreshed value, and a path it could not cover (an include rule
    // that dropped it, an unreadable `churn.file`, a failed `git log`) keeps its
    // legacy value as preserved manual churn instead of losing it.
    restoreLegacyFileChurn(db);
  }
}

function runFileChurnRefresh(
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
        rowCount: loaded.ingested,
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
    stampChurnMeta(db, projectRoot, halfLifeDays, since ?? null);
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

  return finish(ingestFileChurnFromGit(db, base));
}
