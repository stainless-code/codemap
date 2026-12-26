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
  META_CHURN_INDEXED_DAY,
  pruneFileChurnOrphans,
  replaceFileChurn,
  setMeta,
} from "../db";
import type { FileChurnRow } from "../db";
import { createDiskSpelling, foldPath } from "../disk-spelling";
import { gitSpawnEnv } from "../git-env";
import {
  getChurnFilePath,
  getChurnHalfLifeDays,
  getChurnSince,
  getProjectRoot,
} from "../runtime";
import type { CodemapDatabase } from "../sqlite-db";
import { lacksObjects, readLocalHistory } from "./git-tree";
import type { LocalHistory } from "./git-tree";
import { ingestChurnFromConfigPath } from "./ingest-churn-run";

export const DEFAULT_CHURN_HALF_LIFE_DAYS = 90;
const MIN_COMMITS_FOR_TREND = 4;
const TREND_ACCELERATING_RATIO = 0.6;
const TREND_COOLING_RATIO = 0.4;

type GitWorkTreeProbe =
  | { kind: "worktree"; root: string }
  | { kind: "not-a-repository" }
  | { kind: "unavailable"; detail: string };

function probeGitWorkTree(projectRoot: string): GitWorkTreeProbe {
  const r = spawnSync("git", ["rev-parse", "--show-toplevel"], {
    cwd: projectRoot,
    env: gitSpawnEnv(projectRoot),
    encoding: "utf-8",
  });
  const top = r.stdout?.trim() ?? "";
  if (r.status === 0 && top.length > 0) return { kind: "worktree", root: top };
  const stderr = r.stderr?.trim() ?? "";
  // External: a linked worktree whose git dir is momentarily unavailable
  // reports `not a git repository: <gitdir>`; only the plain form proves no
  // later pass can recompute the rows, so this one stays `unavailable` and
  // the derived rows survive.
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
  lines?: boolean;
  churnFile?: string | null;
  mode?: ChurnRefreshMode;
  changedPaths?: string[];
  commit?: string;
  history?: ChurnHistory | undefined;
}

export interface ChurnIngestResult {
  ok: boolean;
  rowCount: number;
  elapsedMs: number;
  reason?: string;
}

interface FileCommits {
  times: number[];
  lines: { added: number; removed: number } | null;
}

interface GitHead {
  commit: string;
  day: number;
}

type HistoryDetail = LocalHistory | "no-lines";

function detailToRead(projectRoot: string, lines: boolean): HistoryDetail {
  const local = readLocalHistory(projectRoot);
  return lines || local === "commits" ? local : "no-lines";
}

const dayOf = (epochSeconds: number): number =>
  Math.floor(epochSeconds / 86_400);

interface CommitWeights {
  commit_count: number;
  recent_weighted: number;
  older_weighted: number;
}

export function computeChurnTrend(acc: CommitWeights): ChurnTrend | null {
  if (acc.commit_count < MIN_COMMITS_FOR_TREND) return null;
  const total = acc.recent_weighted + acc.older_weighted;
  if (total <= 0) return null;
  const ratio = acc.recent_weighted / total;
  if (ratio >= TREND_ACCELERATING_RATIO) return "accelerating";
  if (ratio <= TREND_COOLING_RATIO) return "cooling";
  return "stable";
}

function weighCommits(
  days: readonly number[],
  headDay: number,
  halfLifeDays: number,
): Pick<FileChurnRow, "weighted_commits" | "churn_trend"> {
  let recent_weighted = 0;
  let older_weighted = 0;
  for (const day of days) {
    const ageDays = Math.max(0, headDay - day);
    const weight = 0.5 ** (ageDays / halfLifeDays);
    if (ageDays <= halfLifeDays / 2) recent_weighted += weight;
    else older_weighted += weight;
  }
  return {
    weighted_commits:
      Math.round((recent_weighted + older_weighted) * 1000) / 1000,
    churn_trend: computeChurnTrend({
      commit_count: days.length,
      recent_weighted,
      older_weighted,
    }),
  };
}

function toChurnRows(
  byFile: ReadonlyMap<string, FileCommits>,
  headDay: number,
  halfLifeDays: number,
): FileChurnRow[] {
  const computed_at = new Date().toISOString();
  return [...byFile].map(([file_path, commits]) => {
    const times = commits.times.toSorted((a, b) => a - b);
    const days = times.map(dayOf);
    return {
      file_path,
      commit_count: times.length,
      ...weighCommits(days, headDay, halfLifeDays),
      lines_added: commits.lines?.added ?? null,
      lines_removed: commits.lines?.removed ?? null,
      last_commit_at: new Date(times.at(-1)! * 1000).toISOString(),
      computed_at,
      commit_days: JSON.stringify(days),
    };
  });
}

function weighAgain(
  db: CodemapDatabase,
  headDay: number,
  halfLifeDays: number,
): void {
  const rows = db
    .query<{
      file_path: string;
      commit_days: string;
      weighted_commits: number;
      churn_trend: string | null;
    }>(
      `SELECT file_path, commit_days, weighted_commits, churn_trend
       FROM file_churn WHERE source = 'git'`,
    )
    .all();
  db.transaction(() => {
    for (const row of rows) {
      const { weighted_commits, churn_trend } = weighCommits(
        JSON.parse(row.commit_days) as number[],
        headDay,
        halfLifeDays,
      );
      if (
        weighted_commits !== row.weighted_commits ||
        churn_trend !== row.churn_trend
      ) {
        db.run(
          "UPDATE file_churn SET weighted_commits = ?, churn_trend = ? WHERE file_path = ?",
          [weighted_commits, churn_trend, row.file_path],
        );
      }
    }
  })();
}

function parseGitLog(
  stdout: string,
  options: {
    indexedPaths: Set<string>;
    projectPrefix: string;
    scopeFilter?: Set<string>;
    respelled?: ReadonlyMap<string, string>;
  },
): Map<string, FileCommits> {
  const byFile = new Map<string, FileCommits>();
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
    // External: Git's `--numstat` writes two columns before the path, `--name-status` one.
    const tab2 = line.indexOf("\t", tab + 1);
    const lines =
      tab2 < 0 ? null : [line.slice(0, tab), line.slice(tab + 1, tab2)];
    const gitPath = line.slice((tab2 < 0 ? tab : tab2) + 1);

    const listedPath = indexedPathFromGit(gitPath, options.projectPrefix);
    const filePath =
      listedPath &&
      (options.respelled?.get(foldPath(listedPath)) ?? listedPath);
    if (!filePath || !options.indexedPaths.has(filePath)) continue;
    if (options.scopeFilter && !options.scopeFilter.has(filePath)) continue;

    let commits = byFile.get(filePath);
    if (!commits) {
      commits = { times: [], lines: { added: 0, removed: 0 } };
      byFile.set(filePath, commits);
    }
    commits.times.push(commitTs);
    // External: Git's `--numstat` writes `-` for a file that it treats as binary.
    commits.lines =
      commits.lines === null || lines === null || lines.includes("-")
        ? null
        : {
            added: commits.lines.added + Number(lines[0]),
            removed: commits.lines.removed + Number(lines[1]),
          };
  }
  return byFile;
}

export function countFileChurn(db: CodemapDatabase): number {
  return (
    db.query<{ n: number }>("SELECT COUNT(*) AS n FROM file_churn").get()?.n ??
    0
  );
}

function resolveGitHead(projectRoot: string): GitHead | null {
  const line = askGit(projectRoot, "rev-list", "-1", "--timestamp", "HEAD");
  if (line === null) return null;
  const [time, commit] = line.split(" ");
  return commit === undefined ? null : { commit, day: dayOf(Number(time)) };
}

const resolveCommit = (projectRoot: string, ref: string): string | null =>
  askGit(
    projectRoot,
    "rev-parse",
    "--verify",
    "--end-of-options",
    `${ref}^{commit}`,
  );

function askGit(projectRoot: string, ...args: string[]): string | null {
  const r = spawnSync("git", args, {
    cwd: projectRoot,
    env: gitSpawnEnv(projectRoot),
  });
  if (r.status !== 0) return null;
  const answer = r.stdout.toString().trim();
  return answer.length > 0 ? answer : null;
}

function churnFingerprint(
  halfLifeDays: number,
  since: string | null,
  detail: HistoryDetail,
): string {
  return `${halfLifeDays}|${since ?? ""}|${detail}`;
}

export function indexedDetail(db: CodemapDatabase): HistoryDetail | undefined {
  const fingerprint = getMeta(db, META_CHURN_CONFIG_FINGERPRINT);
  return fingerprint?.split("|").at(-1) as HistoryDetail | undefined;
}

function stampChurnMeta(
  db: CodemapDatabase,
  head: GitHead | null,
  fingerprint: string,
): void {
  if (head) {
    setMeta(db, META_CHURN_INDEXED_COMMIT, head.commit);
    setMeta(db, META_CHURN_INDEXED_DAY, String(head.day));
  }
  setMeta(db, META_CHURN_CONFIG_FINGERPRINT, fingerprint);
}

function canIdleSkipChurn(
  db: CodemapDatabase,
  head: string | null,
  prevHead: string | null,
  fingerprint: string,
): boolean {
  if (!head || !prevHead || head !== prevHead) return false;
  if (countFileChurn(db) === 0) return false;
  return getMeta(db, META_CHURN_CONFIG_FINGERPRINT) === fingerprint;
}

const warnedChurnMessages = new Set<string>();

function warnOnce(message: string): void {
  if (warnedChurnMessages.has(message)) return;
  warnedChurnMessages.add(message);
  console.error(message);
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
  if (!loaded || !loaded.ok) {
    warnOnce(
      `[churn] ${(loaded?.error ?? "config churn.file ingest failed").replace(/\.$/, "")}; no churn rows were loaded from it.`,
    );
    return null;
  }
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

function runChangesLog(
  gitRootRaw: string,
  projectPrefix: string,
  changes: string[],
  scopePaths?: string[],
  ignoresCase = false,
): GitLog {
  const pathspecs =
    scopePaths === undefined || scopePaths.length > MAX_SCOPED_LOG_PATHS
      ? [projectPathspec(projectPrefix)]
      : scopePaths.flatMap((path) => {
          const gitPath = indexedToGitPath(path, projectPrefix);
          if (!ignoresCase) return [`:(literal)${gitPath}`];
          // External: Git can hold an accent in another form than the disk.
          const forms = new Set([
            gitPath,
            gitPath.normalize("NFC"),
            gitPath.normalize("NFD"),
          ]);
          return [...forms].map((form) => `:(icase,literal)${form}`);
        });
  return runGitLog(gitRootRaw, pathspecs, changes);
}

function changesArgs(detail: HistoryDetail, range: string): string[] {
  const changes = detail === "contents" ? "--numstat" : "--name-status";
  return [changes, "--format=COMMIT %H %ct", range];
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
    // External: Windows allows 32,767 characters in a command.
    "--stdin",
  ];
}

function gitLogInput(pathspecs: string[]): string {
  return ["--", ...pathspecs, ""].join("\n");
}

function gitLogOptions(cwd: string) {
  return {
    cwd,
    // External: Git 2.45 and later. Without it, Git downloads what a partial
    // clone lacks, commit by commit.
    env: { ...gitSpawnEnv(cwd), GIT_NO_LAZY_FETCH: "1" },
    encoding: "utf-8",
    maxBuffer: 64 * 1024 * 1024,
  } as const;
}

type GitLog = { ok: true; stdout: string } | { ok: false; stderr: string };

function runGitLog(cwd: string, pathspecs: string[], args: string[]): GitLog {
  const log = spawnSync("git", gitLogArgs(args), {
    ...gitLogOptions(cwd),
    input: gitLogInput(pathspecs),
  });
  if (log.status !== 0) {
    return { ok: false, stderr: log.stderr?.toString().trim() || "unknown" };
  }
  return { ok: true, stdout: log.stdout };
}

export interface ChurnHistory {
  gitRoot: string;
  head: string;
  since: string | null;
  log: GitLog;
}

export function readChurnHistoryAhead(options: {
  projectRoot: string;
  head: string;
  since: string | null;
  lines: boolean;
}): { result: Promise<ChurnHistory | undefined>; cancel: () => void } {
  const projectRoot = resolveRealPath(resolve(options.projectRoot));
  const { head } = options;
  const ref = options.since?.trim();
  const since = ref ? resolveCommit(projectRoot, ref) : null;
  const probe = probeGitWorkTree(projectRoot);
  const detail = detailToRead(projectRoot, options.lines);
  if (
    probe.kind !== "worktree" ||
    (ref && since === null) ||
    detail === "commits"
  ) {
    return { result: Promise.resolve(undefined), cancel: () => {} };
  }
  const gitRoot = probe.root;
  let cancel = () => {};
  const result = new Promise<ChurnHistory | undefined>((done) => {
    const log = execFile(
      "git",
      gitLogArgs(changesArgs(detail, churnRange(since, head))),
      gitLogOptions(gitRoot),
      (error, stdout) => {
        const log = error
          ? ({ ok: false, stderr: "unknown" } as const)
          : ({ ok: true, stdout } as const);
        const isTooLong = error?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
        done(log.ok || isTooLong ? { gitRoot, head, since, log } : undefined);
      },
    );
    // External: Git that ends early closes its input, and its exit code tells the rest.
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

function pathsOfNewCommits(
  db: CodemapDatabase,
  projectRoot: string,
  prevHead: string | null,
  head: string,
): string[] | undefined {
  if (!prevHead) return undefined;
  const sources = db
    .query<{ source: string }>(
      "SELECT DISTINCT source FROM file_churn WHERE source <> 'manual'",
    )
    .all();
  if (sources.length !== 1 || sources[0]?.source !== "git") return undefined;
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

export function ingestFileChurnFromGit(
  db: CodemapDatabase,
  options: {
    projectRoot: string;
    halfLifeDays?: number;
    since?: string | null;
    lines?: boolean;
    churnFile?: string | null;
    quiet?: boolean;
    scopePaths?: string[];
    head?: GitHead | null;
    detail?: HistoryDetail;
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
    fillIngestedChurnGaps(db);
    return finish({ ok: true, rowCount: countFileChurn(db) });
  }

  const projectPrefix = projectPrefixIn(gitRootRaw, projectRoot);

  const head = options.head ?? resolveGitHead(projectRoot);
  const detail =
    options.detail ?? detailToRead(projectRoot, options.lines ?? false);
  const fingerprint = churnFingerprint(halfLife, since, detail);
  if (detail === "commits") {
    const reason = "skipped: this clone lacks the file lists of old commits";
    if (!quiet) console.error(`[churn] ${reason}`);
    replaceFileChurn(db, [], "git");
    stampChurnMeta(db, head, fingerprint);
    return finish({ ok: true, rowCount: countFileChurn(db), reason });
  }
  const scopeFilter = merge && scopePaths ? new Set(scopePaths) : undefined;
  const ignoresCase = createDiskSpelling(projectRoot) !== undefined;
  const isCurrent =
    !merge &&
    history?.head === head?.commit &&
    history?.since === (since ? resolveCommit(projectRoot, since) : null);
  const log: GitLog = isCurrent
    ? history.log
    : runChangesLog(
        gitRootRaw,
        projectPrefix,
        changesArgs(detail, churnRange(since, "HEAD")),
        merge ? scopePaths : undefined,
        ignoresCase,
      );
  if (!log.ok && lacksObjects(log.stderr)) {
    return ingestFileChurnFromGit(db, {
      ...options,
      history: undefined,
      // External: Git may have all contents of some files, but not of others.
      scopePaths: undefined,
      detail: detail === "contents" ? "names" : "commits",
    });
  }
  if (
    (!log.ok || log.stdout.trim() === "") &&
    since !== null &&
    resolveCommit(projectRoot, since) === null
  ) {
    warnOnce(
      `[churn] churn.since "${since}" was not found, so no Git history is counted from it.`,
    );
  }
  if (!log.ok || head === null) {
    const reason = `skipped: git log failed (${log.ok ? "HEAD is gone" : log.stderr})`;
    if (!quiet) console.error(`[churn] ${reason}`);
    const fallback = tryConfigChurnFallback(
      db,
      projectRoot,
      quiet,
      finish,
      churnFile,
    );
    if (fallback) return fallback;
    fillIngestedChurnGaps(db);
    return finish({ ok: false, rowCount: countFileChurn(db), reason });
  }

  const byFile = parseGitLog(log.stdout, {
    indexedPaths,
    projectPrefix,
    scopeFilter,
    respelled: ignoresCase
      ? new Map([...indexedPaths].map((path) => [foldPath(path), path]))
      : undefined,
  });
  const rows = toChurnRows(byFile, head.day, halfLife);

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
  stampChurnMeta(db, head, fingerprint);
  return finish({ ok: true, rowCount });
}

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
      warnOnce(
        `[churn] ${reason.replace(/\.$/, "")}; ${mode === "full" ? "using Git history instead" : "keeping the churn already in the index"}.`,
      );
      if (mode !== "full" || loaded?.cause === "no-indexed-rows") {
        fillIngestedChurnGaps(db);
        return {
          ok: false,
          rowCount: countFileChurn(db),
          elapsedMs: Math.round(performance.now() - t0),
          reason,
        };
      }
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

  const prevHead = getMeta(db, META_CHURN_INDEXED_COMMIT) ?? null;
  const prevDay = getMeta(db, META_CHURN_INDEXED_DAY);
  const head =
    prevHead !== null && prevHead === options?.commit && prevDay !== undefined
      ? { commit: prevHead, day: Number(prevDay) }
      : resolveGitHead(projectRoot);
  const detail = detailToRead(projectRoot, options?.lines ?? false);
  const fp = churnFingerprint(halfLifeDays, since ?? null, detail);

  if (
    mode === "idle" &&
    canIdleSkipChurn(db, head?.commit ?? null, prevHead, fp)
  ) {
    const rowCount = countFileChurn(db);
    return {
      ok: true,
      rowCount,
      elapsedMs: Math.round(performance.now() - t0),
      reason: "skipped: HEAD unchanged",
    };
  }

  const storedFp = getMeta(db, META_CHURN_CONFIG_FINGERPRINT);
  if (mode === "deletions" && (storedFp === undefined || storedFp === fp)) {
    const rowCount = countFileChurn(db);
    stampChurnMeta(db, head, fp);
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
    detail,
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

  if (head && options?.changedPaths && storedFp === fp && !since) {
    const touched = pathsOfNewCommits(db, projectRoot, prevHead, head.commit);
    if (touched !== undefined) {
      if (prevDay !== String(head.day)) {
        weighAgain(db, head.day, halfLifeDays);
      }
      const scopePaths = [...new Set([...options.changedPaths, ...touched])];
      if (scopePaths.length > 0) {
        return finish(ingestFileChurnFromGit(db, { ...base, scopePaths }));
      }
      stampChurnMeta(db, head, fp);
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
