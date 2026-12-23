import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

import { closeDb, openDb, openReadonlyDb } from "../db";
import type { CodemapDatabase } from "../db";
import {
  canonicalFsPath,
  canonicalizeProjectFilePath,
  isWithinProjectRoot,
} from "../path-containment";
import {
  getApplyAutoApplyRecipes,
  getCodemapConfig,
  getDatabasePath,
} from "../runtime";
import { parseUnifiedDiffToRows } from "./apply-diff-input";
import { applyDiffPayload } from "./apply-engine";
import type {
  ApplyDiffPayloadOpts,
  ApplyFile,
  ApplyInputRow,
  ApplyJsonPayload,
  SkippedUseRow,
} from "./apply-engine";
import { assertApplyAllowlist, assertApplyAutoFixable } from "./apply-policy";
import { applyRowsError } from "./apply-row-schema";
import { gitSpawnEnv } from "./audit-worktree";
import { hydrateEditRows } from "./edit-rows";
import { withQueryRows } from "./index-engine";
import { collectFiles } from "./index-engine";
import { MIGRATE_CHECKS } from "./migrate-check";
import type { Refusal } from "./migrate-check";
import { readPreparedQuery } from "./query-freshness";
import {
  getQueryRecipeCatalogEntry,
  getQueryRecipeParams,
  getQueryRecipeSql,
} from "./query-recipes";
import { resolveRecipeParams } from "./recipe-params";
import type {
  RecipeParamValues,
  ResolvedRecipeParamValue,
} from "./recipe-params";
import { checkRename } from "./rename-check";
import { createModuleLookup } from "./rename-modules";
import { brokenFilesWithName, findSkippedRenameUses } from "./rename-skipped";
import { createSourceReader } from "./rename-source";
import { runCodemapIndex } from "./run-index";
import { getIndexedContentHash } from "./show-engine";

export type ApplyTerminatedBy = "empty" | "cap" | "conflicts" | "complete";

export interface ApplyRunResult {
  payload: ApplyJsonPayload;
  terminated_by?: ApplyTerminatedBy;
  passes?: number;
}

export interface ApplyFromRecipeOpts {
  projectRoot: string;
  recipeId: string;
  params: RecipeParamValues | undefined;
  dryRun: boolean;
  force: boolean;
  yes: boolean;
  ttyConfirmed?: boolean;
  /** A later pass of the same run: the old name is gone when it worked. */
  isRepeat?: boolean;
  /** When set, refuse before writing if a file to be edited has uncommitted changes. */
  commitMessage?: string;
  /** Files this run already wrote (until-empty passes); excluded from the clean-tree check. */
  commitExcludeFiles?: ReadonlySet<string>;
  /** Wording mode for the clean-tree refusal; defaults to `dryRun`. */
  commitDryRun?: boolean;
}

export async function runApplyFromRecipe(
  opts: ApplyFromRecipeOpts,
): Promise<ApplyRunResult> {
  const allowErr = assertApplyAllowlist({
    recipeId: opts.recipeId,
    yes: opts.yes,
    force: opts.force,
    allowlist: getApplyAutoApplyRecipes(),
    ttyConfirmed: opts.ttyConfirmed,
  });
  if (allowErr !== undefined) {
    throw new ApplyRunError(allowErr);
  }
  if (!opts.dryRun) {
    const fixErr = assertApplyAutoFixable({
      recipeId: opts.recipeId,
      force: opts.force,
    });
    if (fixErr !== undefined) throw new ApplyRunError(fixErr);
  }

  const sql = getQueryRecipeSql(opts.recipeId);
  if (sql === undefined) {
    throw new ApplyRunError(
      `codemap apply: unknown recipe "${opts.recipeId}".`,
    );
  }

  const isBundled =
    getQueryRecipeCatalogEntry(opts.recipeId)?.source === "bundled";
  const isBundledRename = isBundled && opts.recipeId === "rename-preview";
  const migrateCheck = isBundled ? MIGRATE_CHECKS[opts.recipeId] : undefined;

  const resolved = resolveRecipeParams({
    recipeId: opts.recipeId,
    declared: getQueryRecipeParams(opts.recipeId),
    provided: isBundledRename
      ? withProjectPaths(opts.params, opts.projectRoot)
      : opts.params,
  });
  if (!resolved.ok) throw new ApplyRunError(resolved.error);

  const outcome = await readPreparedQuery<ApplyRunResult | Refusal>(
    () =>
      withQueryRows(sql, resolved.values, (rows, db) => {
        const hydrated = hydrateEditRows(rows, db, {
          recipeId: opts.recipeId,
          mode: "apply",
          root: opts.projectRoot,
        });
        const renamed = isBundledRename
          ? checkRenameRun(db, sql, resolved.values, rows, opts)
          : undefined;
        if (renamed && "refusal" in renamed) return renamed;
        const skippedUses =
          renamed?.skipped ??
          migrateCheck?.({
            db,
            projectRoot: opts.projectRoot,
            values: resolved.values,
            rows: rows as ApplyInputRow[],
          }) ??
          [];
        if ("refusal" in skippedUses) return skippedUses;
        const result = applyWithIndex(
          {
            rows: renamed?.rows ?? hydrated,
            projectRoot: opts.projectRoot,
            dryRun: opts.dryRun,
            beforeWrite:
              opts.commitMessage === undefined
                ? undefined
                : commitBeforeWrite(
                    opts.projectRoot,
                    opts.commitDryRun ?? opts.dryRun,
                    opts.commitExcludeFiles,
                  ),
          },
          db,
        );
        if (skippedUses.length > 0) result.payload.skipped_uses = skippedUses;
        return result;
      }),
    { label: "This apply" },
  );
  if ("refusal" in outcome) throw new ApplyRunError(outcome.refusal);
  return outcome;
}

/** Paths as the index writes them: relative to the project, without `./`. */
function withProjectPaths(
  params: RecipeParamValues | undefined,
  projectRoot: string,
): RecipeParamValues | undefined {
  if (params === undefined) return undefined;
  const out = { ...params };
  for (const key of ["define_in", "in_file"]) {
    const path = out[key];
    if (typeof path !== "string" || path === "") continue;
    const inside = projectPath(projectRoot, path);
    if (inside === undefined) {
      throw new ApplyRunError(
        `codemap rename: "${path}" is outside the project.`,
      );
    }
    out[key] = inside && path.endsWith("/") ? `${inside}/` : inside;
  }
  return out;
}

function projectPath(projectRoot: string, path: string): string | undefined {
  const root = resolve(projectRoot);
  const absolute = resolve(root, path);
  for (const [base, target] of [
    [root, absolute],
    [canonicalFsPath(root), canonicalFsPath(absolute)],
  ] as const) {
    if (isWithinProjectRoot(base, target)) {
      return canonicalizeProjectFilePath(base, target);
    }
  }
  return undefined;
}

/** Refuses a rename that can't be right, or returns the uses it leaves alone. */
function checkRenameRun(
  db: CodemapDatabase,
  sql: string,
  values: ResolvedRecipeParamValue[],
  rows: Record<string, unknown>[],
  opts: ApplyFromRecipeOpts,
): Refusal | { skipped: SkippedUseRow[]; rows: Record<string, unknown>[] } {
  const [
    oldName,
    newName,
    kind,
    inFile,
    tests,
    reExports,
    defineIn,
    defineLine,
  ] = values;
  const reader = createSourceReader(opts.projectRoot);
  const context = {
    db,
    oldName: String(oldName),
    reader,
    lookup: createModuleLookup(db, opts.projectRoot),
    brokenFiles: brokenFilesWithName(db, String(oldName), reader),
  };
  const check = checkRename(
    db,
    {
      oldName: context.oldName,
      newName: String(newName),
      kind: kind === null ? null : String(kind),
      includeTests: tests === null || Boolean(tests),
      defineIn: defineIn === null ? null : String(defineIn),
      defineLine: defineLine === null ? null : Number(defineLine),
    },
    rows as ApplyInputRow[],
    { ...context, sourceOf: reader.sourceOf },
  );
  if ("refusal" in check) {
    return opts.isRepeat && rows.length === 0 ? { skipped: [], rows } : check;
  }
  const meant = (rows as ApplyInputRow[]).filter(check.isMeant);
  const config = getCodemapConfig();
  const skipped = findSkippedRenameUses({
    ...context,
    rows: meant,
    exports: check.exports,
    unreadFiles: collectFiles({
      config: { ...config, include: ["**/*.{vue,svelte,mdx}"] },
    }),
  });
  if (inFile === null && tests && reExports) {
    return { skipped, rows: meant };
  }
  const all = db
    .query<SkippedUseRow>(sql)
    .all(oldName, newName, kind, null, 1, 1, defineIn, defineLine);
  const seen = new Set(
    [...meant, ...skipped].map((row) =>
      JSON.stringify([row.file_path, row.line_start]),
    ),
  );
  const leftOut = all.filter((row) => {
    const key = JSON.stringify([row.file_path, row.line_start]);
    return check.isMeant(row) && !seen.has(key) && seen.add(key);
  });
  return {
    skipped: [...skipped, ...leftOut].map(({ file_path, line_start }) => ({
      file_path,
      line_start,
    })),
    rows: meant,
  };
}

export interface ApplyFromRowsOpts {
  projectRoot: string;
  rows: Record<string, unknown>[];
  dryRun: boolean;
  /** When set, refuse before writing if a file to be edited has uncommitted changes. */
  commitMessage?: string;
  commitExcludeFiles?: ReadonlySet<string>;
  commitDryRun?: boolean;
}

export async function runApplyFromRows(
  opts: ApplyFromRowsOpts,
): Promise<ApplyRunResult> {
  const rowsError = applyRowsError(opts.rows);
  if (rowsError !== undefined) {
    throw new ApplyRunError(`codemap apply: invalid apply rows — ${rowsError}`);
  }
  const beforeWrite =
    opts.commitMessage === undefined
      ? undefined
      : commitBeforeWrite(
          opts.projectRoot,
          opts.commitDryRun ?? opts.dryRun,
          opts.commitExcludeFiles,
        );
  const databasePath = getDatabasePath();
  if (databasePath !== ":memory:" && !existsSync(databasePath)) {
    return { payload: applyDiffPayload({ ...opts, beforeWrite }) };
  }
  return readPreparedQuery(
    () => {
      const db = openReadonlyDb();
      try {
        return db.transaction(() =>
          applyWithIndex({ ...opts, beforeWrite }, db),
        )();
      } finally {
        closeDb(db, { readonly: true });
      }
    },
    { label: "This apply" },
  );
}

function applyWithIndex(
  opts: ApplyDiffPayloadOpts,
  db: CodemapDatabase,
): ApplyRunResult {
  const hasFiles =
    db
      .query(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'files'",
      )
      .get() != null;
  return {
    payload: applyDiffPayload(
      hasFiles
        ? {
            ...opts,
            indexedContentHash: (path) => getIndexedContentHash(db, path),
          }
        : opts,
    ),
  };
}

export async function runApplyFromDiffText(opts: {
  projectRoot: string;
  diffText: string;
  dryRun: boolean;
  commitMessage?: string;
  commitExcludeFiles?: ReadonlySet<string>;
  commitDryRun?: boolean;
}): Promise<ApplyRunResult> {
  let rows: ReturnType<typeof parseUnifiedDiffToRows>;
  try {
    rows = parseUnifiedDiffToRows(opts.diffText, opts.projectRoot);
  } catch (error) {
    throw new ApplyRunError(
      error instanceof Error ? error.message : String(error),
    );
  }
  return runApplyFromRows({
    projectRoot: opts.projectRoot,
    rows,
    dryRun: opts.dryRun,
    commitMessage: opts.commitMessage,
    commitExcludeFiles: opts.commitExcludeFiles,
    commitDryRun: opts.commitDryRun,
  });
}

function mergeApplyFiles(
  accumulated: Map<string, ApplyFile>,
  incoming: ApplyFile[],
): void {
  for (const f of incoming) {
    const prev = accumulated.get(f.file_path);
    if (prev === undefined) {
      accumulated.set(f.file_path, { ...f });
      continue;
    }
    accumulated.set(f.file_path, {
      file_path: f.file_path,
      rows_applied: prev.rows_applied + f.rows_applied,
      warnings: [...(prev.warnings ?? []), ...(f.warnings ?? [])],
    });
  }
}

function withMergedApplyFiles(
  payload: ApplyJsonPayload,
  accumulated: Map<string, ApplyFile>,
): ApplyJsonPayload {
  if (accumulated.size === 0) return payload;
  const files = [...accumulated.values()];
  return {
    ...payload,
    files,
    summary: {
      ...payload.summary,
      files: files.length,
      files_modified: files.filter((f) => f.rows_applied > 0).length,
    },
  };
}

/** Terminal fixpoint probe is dry-run; reflect prior apply passes in `applied` / `files`. */
function finalizeFixpointPayload(
  probe: ApplyJsonPayload,
  accumulated: Map<string, ApplyFile>,
  extras: {
    passes: number;
    terminated_by: ApplyTerminatedBy;
    invocationMode: "dry-run" | "apply";
  },
): ApplyJsonPayload {
  const merged = withMergedApplyFiles({ ...probe, ...extras }, accumulated);
  const totalRowsApplied = [...accumulated.values()].reduce(
    (n, f) => n + f.rows_applied,
    0,
  );
  if (totalRowsApplied === 0) {
    return { ...merged, mode: extras.invocationMode };
  }
  return {
    ...merged,
    mode: "apply",
    applied: true,
    summary: {
      ...merged.summary,
      rows_applied: totalRowsApplied,
    },
  };
}

export async function runApplyUntilEmpty(opts: {
  projectRoot: string;
  recipeId: string;
  params: RecipeParamValues | undefined;
  dryRun: boolean;
  force: boolean;
  yes: boolean;
  maxPasses: number;
  ttyConfirmed?: boolean;
  commitMessage?: string;
}): Promise<ApplyRunResult> {
  const touchedAcrossPasses = new Map<string, ApplyFile>();
  let last: ApplyRunResult = {
    payload: {
      mode: opts.dryRun ? "dry-run" : "apply",
      applied: false,
      files: [],
      conflicts: [],
      summary: {
        files: 0,
        files_modified: 0,
        rows: 0,
        rows_applied: 0,
        conflicts: 0,
        files_with_conflicts: 0,
      },
    },
  };

  // A skipped use is anchored on the pre-rename target symbol, so a pass
  // after the reindex can no longer see it — collect reports across passes.
  const skippedAcrossPasses = new Map<string, SkippedUseRow>();
  const collectSkippedUses = (payload: ApplyJsonPayload): void => {
    for (const use of payload.skipped_uses ?? []) {
      skippedAcrossPasses.set(`${use.file_path}:${use.line_start}`, use);
    }
  };
  const withCollectedSkippedUses = (
    payload: ApplyJsonPayload,
  ): ApplyJsonPayload => {
    if (skippedAcrossPasses.size === 0) return payload;
    return {
      ...payload,
      skipped_uses: [...skippedAcrossPasses.values()].sort(
        (a, b) =>
          a.file_path.localeCompare(b.file_path) || a.line_start - b.line_start,
      ),
    };
  };

  const guardedRecipe = async (
    passDryRun: boolean,
  ): Promise<ApplyRunResult> => {
    try {
      return await runApplyFromRecipe({
        projectRoot: opts.projectRoot,
        recipeId: opts.recipeId,
        params: opts.params,
        dryRun: passDryRun,
        force: opts.force,
        yes: opts.yes,
        ttyConfirmed: opts.ttyConfirmed,
        commitMessage: opts.commitMessage,
        commitExcludeFiles: new Set(touchedAcrossPasses.keys()),
        commitDryRun: opts.dryRun,
        isRepeat: touchedAcrossPasses.size > 0,
      });
    } catch (error) {
      // The guard's ApplyRunError may arrive re-wrapped (class lost) after
      // crossing the guarded reader path; match on the message.
      if (
        error instanceof Error &&
        touchedAcrossPasses.size > 0 &&
        error.message.includes("uncommitted changes")
      ) {
        const written = [...touchedAcrossPasses.keys()].join(", ");
        throw new ApplyRunError(
          `${error.message} Earlier passes of this run already wrote ${written} and are not committed.`,
        );
      }
      throw error;
    }
  };

  for (let pass = 1; pass <= opts.maxPasses; pass++) {
    last = await guardedRecipe(true);
    collectSkippedUses(last.payload);
    if (last.payload.conflicts.length > 0) {
      return {
        payload: withCollectedSkippedUses(
          finalizeFixpointPayload(last.payload, touchedAcrossPasses, {
            passes: pass,
            terminated_by: "conflicts",
            invocationMode: opts.dryRun ? "dry-run" : "apply",
          }),
        ),
        passes: pass,
        terminated_by: "conflicts",
      };
    }
    if (last.payload.summary.rows === 0) {
      return {
        payload: withCollectedSkippedUses(
          finalizeFixpointPayload(last.payload, touchedAcrossPasses, {
            passes: pass,
            terminated_by: "empty",
            invocationMode: opts.dryRun ? "dry-run" : "apply",
          }),
        ),
        passes: pass,
        terminated_by: "empty",
      };
    }
    if (opts.dryRun) {
      return {
        payload: withCollectedSkippedUses(
          finalizeFixpointPayload(last.payload, touchedAcrossPasses, {
            passes: pass,
            terminated_by: "complete",
            invocationMode: opts.dryRun ? "dry-run" : "apply",
          }),
        ),
        passes: pass,
        terminated_by: "complete",
      };
    }

    last = await guardedRecipe(false);
    collectSkippedUses(last.payload);
    if (last.payload.conflicts.length > 0) {
      return {
        payload: withCollectedSkippedUses(
          finalizeFixpointPayload(last.payload, touchedAcrossPasses, {
            passes: pass,
            terminated_by: "conflicts",
            invocationMode: opts.dryRun ? "dry-run" : "apply",
          }),
        ),
        passes: pass,
        terminated_by: "conflicts",
      };
    }
    if (last.payload.applied) {
      mergeApplyFiles(touchedAcrossPasses, last.payload.files);
    }
    const touched = last.payload.files.map((f) => f.file_path);
    if (touched.length > 0) {
      const db = openDb();
      try {
        await runCodemapIndex(db, {
          mode: "files",
          files: touched,
          quiet: true,
        });
      } finally {
        closeDb(db);
      }
    }
  }

  return {
    payload: withCollectedSkippedUses(
      finalizeFixpointPayload(last.payload, touchedAcrossPasses, {
        passes: opts.maxPasses,
        terminated_by: "cap",
        invocationMode: opts.dryRun ? "dry-run" : "apply",
      }),
    ),
    passes: opts.maxPasses,
    terminated_by: "cap",
  };
}

const GIT_MAX_BUFFER = 64 * 1024 * 1024;

interface GitResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

/** A commit keeps the author, config and language of the caller, and only looks up the repository anew. */
function gitCommitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) {
    delete env[name];
  }
  return env;
}

function runGit(
  cwd: string,
  args: string[],
  input?: string,
  env = gitSpawnEnv(),
): GitResult {
  const out = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env,
    maxBuffer: GIT_MAX_BUFFER,
    input,
  });
  return {
    status: out.status,
    stdout: out.stdout ?? "",
    stderr: out.stderr ?? "",
    error: out.error,
  };
}

function gitDetail(out: GitResult): string {
  return (
    out.stderr.trim() ||
    out.stdout.trim() ||
    out.error?.message ||
    `git exited with code ${out.status}.`
  );
}

function gitFailure(
  projectRoot: string,
  args: string[],
  what: string,
  input?: string,
): string | undefined {
  const out = runGit(projectRoot, args, input);
  if (out.status === 0) return out.stdout;
  if (out.stderr.includes("not a git repository")) return undefined;
  throw new ApplyRunError(
    `codemap apply: --commit needs ${what}, but git failed: ${gitDetail(out)}`,
  );
}

function pathspecInput(paths: readonly string[]): string {
  return paths.map((p) => `${p}\0`).join("");
}

/**
 * Tracked paths among `filePaths` (canonical, project-relative, as the
 * engine resolved them) with uncommitted changes (staged or unstaged).
 * Porcelain output is repository-root-relative, so paths map through
 * `git rev-parse --show-prefix`. Untracked files do not count: committing a
 * touched new file is the requested operation, and `git add` stages it whole
 * anyway. Empty outside a git repo: the commit step reports that itself.
 */
export function uncommittedFiles(
  projectRoot: string,
  filePaths: readonly string[],
): string[] {
  const wanted = [...new Set(filePaths.filter((f) => f.length > 0))];
  if (wanted.length === 0) return [];
  const prefixOut = gitFailure(
    projectRoot,
    ["rev-parse", "--show-prefix"],
    "a clean-tree check via `git rev-parse`",
  );
  if (prefixOut === undefined) return [];
  const topOut = gitFailure(
    projectRoot,
    ["rev-parse", "--show-toplevel"],
    "a clean-tree check via `git rev-parse`",
  );
  if (topOut === undefined) return [];
  const prefix = prefixOut.trim();
  const topLevel = topOut.trim();
  const rootPaths = wanted.map((f) => `${prefix}${f}`);
  // `git status` has no --pathspec-from-file: read the whole tree and
  // intersect with the wanted paths in memory.
  const stdout = gitFailure(
    topLevel,
    ["status", "--porcelain=v1", "-z", "--untracked-files=no"],
    "a clean-tree check via `git status`",
  );
  if (stdout === undefined) return [];
  const dirty = new Set<string>();
  const records = stdout.split("\0");
  for (let i = 0; i < records.length; i++) {
    const record = records[i]!;
    if (record.length < 4) continue;
    const xy = record.slice(0, 2);
    if (xy === "  ") continue;
    dirty.add(record.slice(3));
    if (xy.includes("R") || xy.includes("C")) i++;
  }
  return wanted.filter((_f, i) => dirty.has(rootPaths[i]!));
}

function commitBeforeWrite(
  projectRoot: string,
  dryRun: boolean,
  exclude?: ReadonlySet<string>,
): (files: string[]) => void {
  return (files) => {
    const dirty = uncommittedFiles(
      projectRoot,
      files.filter((f) => exclude?.has(f) !== true),
    );
    if (dirty.length === 0) return;
    const names = dirty.join(", ");
    if (dryRun) {
      throw new ApplyRunError(
        `codemap apply: --dry-run with --commit: nothing was written, and a real run would be refused because a file it would edit has uncommitted changes: ${names}. Commit or stash your changes in those files first, or omit --commit (leave out commit_message).`,
      );
    }
    throw new ApplyRunError(
      `codemap apply: --commit stages whole files, so it cannot run while a file it edits has uncommitted changes. Commit or stash your changes in ${names} first, or omit --commit (leave out commit_message).`,
    );
  };
}

/** Git commit after apply when payload is commit-safe (no partial fixpoint). */
export function gitCommitAfterApplyIfEligible(opts: {
  projectRoot: string;
  message: string;
  payload: ApplyJsonPayload;
}): string | undefined {
  if (!opts.payload.applied || opts.payload.conflicts.length > 0) {
    return undefined;
  }
  const term = opts.payload.terminated_by;
  if (term !== undefined && term !== "empty") {
    return `codemap apply: --commit requires fixpoint terminated_by "empty" (got "${term}"). Omit --commit or raise --max-passes.`;
  }
  const filePaths = opts.payload.files.map((f) => f.file_path);
  if (filePaths.length === 0) return undefined;
  return gitCommitAppliedFiles({
    projectRoot: opts.projectRoot,
    message: opts.message,
    filePaths,
  });
}

function failedCommitText(
  verb: "add" | "commit",
  out: GitResult,
  filePaths: readonly string[],
): string {
  const state =
    verb === "add"
      ? "The edits are on disk."
      : "The edits are on disk and staged.";
  return `git ${verb} failed: ${gitDetail(out)} ${state} Files: ${filePaths.join(", ")}. Fix the cause and commit them, or undo them with Git.`;
}

export function gitCommitAppliedFiles(opts: {
  projectRoot: string;
  message: string;
  filePaths: string[];
}): string | undefined {
  if (opts.filePaths.length === 0) return undefined;
  const input = pathspecInput(opts.filePaths);
  const add = runGit(
    opts.projectRoot,
    [
      "--literal-pathspecs",
      "add",
      "--pathspec-from-file=-",
      "--pathspec-file-nul",
    ],
    input,
    gitCommitEnv(),
  );
  if (add.status !== 0) {
    return failedCommitText("add", add, opts.filePaths);
  }
  const commit = runGit(
    opts.projectRoot,
    [
      "--literal-pathspecs",
      "commit",
      "--only",
      "-m",
      opts.message,
      "--pathspec-from-file=-",
      "--pathspec-file-nul",
    ],
    input,
    gitCommitEnv(),
  );
  if (commit.status !== 0) {
    return failedCommitText("commit", commit, opts.filePaths);
  }
  return undefined;
}

export class ApplyRunError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ApplyRunError";
  }
}
