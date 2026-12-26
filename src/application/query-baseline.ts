import { closeDb, getQueryBaseline, openReadonlyDb } from "../db";
import { diffRows } from "../diff-rows";
import { filterRowsByChangedFiles } from "../git-changed";
import { answerActions } from "./answer-notes";
import { hydrateEditRows } from "./edit-rows";
import type { QueryBindValue } from "./query-engine";
import { enrichQueryError } from "./query-errors";
import { getQueryRecipeIdentity } from "./query-recipes";
import { assertAdHocSqlAllowed } from "./recipes-loader";
import type { RecipeAction } from "./recipes-loader";
import { queryRowKey } from "./row-identity";

export interface QueryBaselineMeta {
  name: string;
  recipe_id: string | null;
  row_count: number;
  git_ref: string | null;
  created_at: number;
}

export interface QueryBaselineDiffPayload {
  baseline: QueryBaselineMeta;
  current_row_count: number | null;
  actions?: readonly RecipeAction[];
  added: unknown[] | null;
  removed: unknown[] | null;
}

export interface QueryBaselineDiffSummaryPayload {
  baseline: QueryBaselineMeta;
  current_row_count: number | null;
  added: number | null;
  removed: number | null;
}

export interface QueryBaselineError {
  error: string;
}

export function compareQueryBaseline(opts: {
  baselineName: string;
  sql: string;
  bindValues?: QueryBindValue[];
  changedFiles?: Set<string>;
  summary?: boolean;
  isMeasured: boolean;
  recipeActions?: readonly RecipeAction[];
  recipeId?: string;
  root?: string;
  adHoc?: boolean;
  onRows?: ((rows: readonly unknown[]) => void) | undefined;
}):
  | QueryBaselineDiffPayload
  | QueryBaselineDiffSummaryPayload
  | QueryBaselineError {
  try {
    assertAdHocSqlAllowed(opts.sql);
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
  const db = openReadonlyDb();
  let baselineRow: ReturnType<typeof getQueryBaseline>;
  try {
    db.run("PRAGMA query_only = 1");
    baselineRow = getQueryBaseline(db, opts.baselineName);
    if (baselineRow === undefined) {
      return {
        error: `codemap: no baseline named "${opts.baselineName}". List saved baselines via \`codemap query --baselines\` or the \`list_baselines\` tool.`,
      };
    }

    let baselineRows: unknown[];
    try {
      const parsed: unknown = JSON.parse(baselineRow.rows_json);
      if (!Array.isArray(parsed)) {
        return {
          error: `codemap: baseline "${opts.baselineName}" has corrupt rows_json — drop and re-save.`,
        };
      }
      baselineRows = parsed;
    } catch {
      return {
        error: `codemap: baseline "${opts.baselineName}" has corrupt rows_json — drop and re-save.`,
      };
    }

    let currentRows: unknown[];
    try {
      currentRows = db
        .query(opts.sql)
        .all(...(opts.bindValues ?? [])) as unknown[];
    } catch (err) {
      return {
        error: enrichQueryError(
          err instanceof Error ? err.message : String(err),
          db,
          opts.sql,
          { adHoc: opts.adHoc === true },
        ),
      };
    }

    if (opts.changedFiles !== undefined) {
      currentRows = filterRowsByChangedFiles(currentRows, opts.changedFiles);
    }
    currentRows = hydrateEditRows(currentRows, db, {
      recipeId: opts.recipeId,
      root: opts.root,
    });
    opts.onRows?.(currentRows);

    const identity =
      opts.recipeId === undefined
        ? undefined
        : getQueryRecipeIdentity(opts.recipeId);
    let added: unknown[];
    let removed: unknown[];
    try {
      const keyForRow =
        identity === undefined
          ? (row: unknown): string => JSON.stringify(row)
          : (row: unknown): string => queryRowKey(row, identity);
      ({ added, removed } = diffRows(baselineRows, currentRows, keyForRow));
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const recipeArg =
        opts.recipeId === undefined ? "" : ` --recipe ${opts.recipeId}`;
      return {
        error: `codemap: baseline "${opts.baselineName}" cannot be compared with this build's row identity${opts.recipeId === undefined ? "" : ` for recipe "${opts.recipeId}"`}: ${detail} Save it again with \`codemap query${recipeArg} --save-baseline=${opts.baselineName}\` and the same --params.`,
      };
    }

    const meta: QueryBaselineMeta = {
      name: baselineRow.name,
      recipe_id: baselineRow.recipe_id,
      row_count: baselineRow.row_count,
      git_ref: baselineRow.git_ref,
      created_at: baselineRow.created_at,
    };

    if (!opts.isMeasured) {
      return {
        baseline: meta,
        current_row_count: null,
        added: null,
        removed: null,
      };
    }
    if (opts.summary) {
      return {
        baseline: meta,
        current_row_count: currentRows.length,
        added: added.length,
        removed: removed.length,
      };
    }

    return {
      baseline: meta,
      current_row_count: currentRows.length,
      ...answerActions(added, opts.recipeActions),
      added,
      removed,
    };
  } finally {
    closeDb(db, { readonly: true });
  }
}

export function baselineQueryIncompatibility(args: {
  baseline?: string;
  format?: string;
  group_by?: string;
  summary?: boolean;
}): string | undefined {
  if (args.baseline === undefined) return undefined;
  const offenders: string[] = [];
  if (args.format !== undefined && args.format !== "json") {
    offenders.push(`format=${args.format}`);
  }
  if (args.group_by !== undefined) offenders.push("group_by");
  if (offenders.length === 0) return undefined;
  return `codemap: baseline cannot be combined with ${offenders.join(", ")} (different output shapes).`;
}

export function unmeasuredBaselineMessage(
  name: string,
  notMeasured: string,
): string {
  return `codemap: baseline "${name}" not saved. ${notMeasured}`;
}
