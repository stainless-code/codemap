import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

import { closeDb, openDb, openReadonlyDb } from "../db";
import type { CodemapDatabase } from "../db";
import { canonicalizeProjectFilePath } from "../path-containment";
import { getApplyAutoApplyRecipes, getDatabasePath } from "../runtime";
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
import { withQueryRows } from "./index-engine";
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

  const isBundledRename =
    opts.recipeId === "rename-preview" &&
    getQueryRecipeCatalogEntry(opts.recipeId)?.source === "bundled";

  const resolved = resolveRecipeParams({
    recipeId: opts.recipeId,
    declared: getQueryRecipeParams(opts.recipeId),
    provided: isBundledRename
      ? withProjectPaths(opts.params, opts.projectRoot)
      : opts.params,
  });
  if (!resolved.ok) throw new ApplyRunError(resolved.error);

  const outcome = await readPreparedQuery<ApplyRunResult | RenameRefusal>(
    () =>
      withQueryRows(sql, resolved.values, (rows, db) => {
        const skippedUses = isBundledRename
          ? checkRenameRun(db, sql, resolved.values, rows, opts)
          : [];
        if ("refusal" in skippedUses) return skippedUses;
        const result = applyWithIndex(
          { rows, projectRoot: opts.projectRoot, dryRun: opts.dryRun },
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

interface RenameRefusal {
  refusal: string;
}

function withProjectPaths(
  params: RecipeParamValues | undefined,
  projectRoot: string,
): RecipeParamValues | undefined {
  if (params === undefined) return undefined;
  const out = { ...params };
  for (const key of ["define_in", "in_file"]) {
    const path = out[key];
    if (typeof path === "string" && /^(\.\.?)?\//.test(path)) {
      const inside = canonicalizeProjectFilePath(resolve(projectRoot), path);
      out[key] = inside && path.endsWith("/") ? `${inside}/` : inside;
    }
  }
  return out;
}

/** Refuses a rename that can't be right, or returns the uses it leaves alone. */
function checkRenameRun(
  db: CodemapDatabase,
  sql: string,
  values: ResolvedRecipeParamValue[],
  rows: Record<string, unknown>[],
  opts: ApplyFromRecipeOpts,
): SkippedUseRow[] | RenameRefusal {
  const [oldName, newName, kind, inFile, tests, reExports, defineIn] = values;
  const reader = createSourceReader(opts.projectRoot);
  const context = {
    db,
    projectRoot: opts.projectRoot,
    oldName: String(oldName),
    reader,
    brokenFiles: brokenFilesWithName(db, String(oldName), reader),
    rows: rows as ApplyInputRow[],
  };
  const check = checkRename(
    db,
    {
      oldName: context.oldName,
      newName: String(newName),
      kind: kind === null ? null : String(kind),
      includeTests: tests === null || Boolean(tests),
      defineIn: defineIn === null ? null : String(defineIn),
    },
    context.rows,
    { brokenFiles: context.brokenFiles, sourceOf: reader.sourceOf },
  );
  if ("refusal" in check) {
    return opts.isRepeat && rows.length === 0 ? [] : check;
  }
  const skipped = findSkippedRenameUses({ ...context, exports: check.exports });
  if (inFile === null && tests && reExports) return skipped;
  const all = db
    .query<SkippedUseRow>(sql)
    .all(oldName, newName, kind, null, 1, 1, defineIn);
  const seen = new Set(
    [...rows, ...skipped].map((row) =>
      JSON.stringify([row.file_path, row.line_start]),
    ),
  );
  return [
    ...skipped,
    ...all.filter((row) => {
      const key = JSON.stringify([row.file_path, row.line_start]);
      return !seen.has(key) && seen.add(key);
    }),
  ].map(({ file_path, line_start }) => ({ file_path, line_start }));
}

export interface ApplyFromRowsOpts {
  projectRoot: string;
  rows: Record<string, unknown>[];
  dryRun: boolean;
}

export async function runApplyFromRows(
  opts: ApplyFromRowsOpts,
): Promise<ApplyRunResult> {
  const rowsError = applyRowsError(opts.rows);
  if (rowsError !== undefined) {
    throw new ApplyRunError(`codemap apply: invalid apply rows — ${rowsError}`);
  }
  const databasePath = getDatabasePath();
  if (databasePath !== ":memory:" && !existsSync(databasePath)) {
    return { payload: applyDiffPayload(opts) };
  }
  return readPreparedQuery(
    () => {
      const db = openReadonlyDb();
      try {
        return db.transaction(() => applyWithIndex(opts, db))();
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

  for (let pass = 1; pass <= opts.maxPasses; pass++) {
    last = await runApplyFromRecipe({
      projectRoot: opts.projectRoot,
      recipeId: opts.recipeId,
      params: opts.params,
      dryRun: true,
      force: opts.force,
      yes: opts.yes,
      ttyConfirmed: opts.ttyConfirmed,
      isRepeat: pass > 1,
    });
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

    last = await runApplyFromRecipe({
      projectRoot: opts.projectRoot,
      recipeId: opts.recipeId,
      params: opts.params,
      dryRun: false,
      force: opts.force,
      yes: opts.yes,
      ttyConfirmed: opts.ttyConfirmed,
      isRepeat: pass > 1,
    });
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

export function gitCommitAppliedFiles(opts: {
  projectRoot: string;
  message: string;
  filePaths: string[];
}): string | undefined {
  if (opts.filePaths.length === 0) return undefined;
  const add = spawnSync(
    "git",
    ["--literal-pathspecs", "add", "--", ...opts.filePaths],
    {
      cwd: opts.projectRoot,
      encoding: "utf8",
    },
  );
  if (add.status !== 0) {
    return `git add failed: ${add.stderr || add.stdout || "unknown error"}`;
  }
  const commit = spawnSync(
    "git",
    [
      "--literal-pathspecs",
      "commit",
      "--only",
      "-m",
      opts.message,
      "--",
      ...opts.filePaths,
    ],
    { cwd: opts.projectRoot, encoding: "utf8" },
  );
  if (commit.status !== 0) {
    return `git commit failed: ${commit.stderr || commit.stdout || "unknown error"}`;
  }
  return undefined;
}

export class ApplyRunError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ApplyRunError";
  }
}
