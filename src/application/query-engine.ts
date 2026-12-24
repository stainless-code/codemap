import { closeDb, openReadonlyDb } from "../db";
import { filterRowsByChangedFiles } from "../git-changed";
import {
  discoverWorkspaceRoots,
  firstDirectory,
  groupRowsBy,
  loadCodeowners,
  makePackageBucketizer,
} from "../group-by";
import type { Bucketizer, GroupByMode } from "../group-by";
import type { CodemapDatabase } from "../sqlite-db";
import { answerActions } from "./answer-notes";
import { hydrateEditRows } from "./edit-rows";
import { assertSingleQueryStatement, enrichQueryError } from "./query-errors";
import { assertAdHocSqlAllowed } from "./recipes-loader";
import type { RecipeAction } from "./recipes-loader";

export type QueryBindValue = string | number | bigint | null;

export interface ExecuteQueryOpts {
  sql: string;
  summary?: boolean;
  changedFiles?: Set<string> | undefined;
  groupBy?: GroupByMode | undefined;
  /** For a grouped answer. Next to a plain list they are the caller's to send. */
  recipeActions?: readonly RecipeAction[] | undefined;
  /** Present only for recipe runs; ties edit-row hydration to the recipe that ran. */
  recipeId?: string | null | undefined;
  bindValues?: QueryBindValue[] | undefined;
  adHoc?: boolean;
  root: string;
}

export type QueryResultPayload =
  | unknown[]
  | { count: number }
  | {
      group_by: GroupByMode;
      actions?: readonly RecipeAction[];
      groups: unknown[];
    }
  | {
      group_by: GroupByMode;
      groups: Array<{ key: string; count: number }>;
    };

export interface ExecuteQueryError {
  error: string;
}

export function executeQuery(
  opts: ExecuteQueryOpts,
): QueryResultPayload | ExecuteQueryError {
  // Validate before opening, so a rejected statement touches nothing on disk.
  try {
    assertAdHocSqlAllowed(opts.sql);
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
  const db = openReadonlyDb();
  try {
    // Keep query_only as an additional guard on the read-only connection.
    db.run("PRAGMA query_only = 1");
    return executeQueryOnDb(db, opts);
  } finally {
    closeDb(db, { readonly: true });
  }
}

// try/catch preserves the `{error}` envelope per call so siblings keep running.
function executeQueryOnDb(
  db: CodemapDatabase,
  opts: ExecuteQueryOpts,
): QueryResultPayload | ExecuteQueryError {
  try {
    assertAdHocSqlAllowed(opts.sql);
    assertSingleQueryStatement(opts.sql);
    let rows = db.query(opts.sql).all(...(opts.bindValues ?? [])) as unknown[];

    if (opts.changedFiles !== undefined) {
      rows = filterRowsByChangedFiles(rows, opts.changedFiles);
    }
    rows = hydrateEditRows(rows, db, {
      recipeId: opts.recipeId,
      root: opts.root,
    });

    if (opts.groupBy !== undefined) {
      const bucketize = resolveBucketizer(opts.groupBy, opts.root);
      if ("error" in bucketize) return bucketize;

      const noBucketLabel =
        opts.groupBy === "owner" ? "<no-owner>" : "<unknown>";
      const grouped = groupRowsBy(rows, bucketize.fn, noBucketLabel);

      if (opts.summary) {
        return {
          group_by: opts.groupBy,
          groups: grouped.map((g) => ({ key: g.key, count: g.count })),
        };
      }
      return {
        group_by: opts.groupBy,
        ...answerActions(rows, opts.recipeActions),
        groups: grouped,
      };
    }

    if (opts.summary) {
      return { count: rows.length };
    }

    return rows;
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
}

export type BatchStatementResolved = Omit<ExecuteQueryOpts, "root">;

export function executeQueryBatch(opts: {
  statements: BatchStatementResolved[];
  root: string;
}): Array<QueryResultPayload | ExecuteQueryError> {
  // A batch whose statements are all rejected never opens the index.
  const rejected = opts.statements.map((s) => {
    try {
      assertAdHocSqlAllowed(s.sql);
      return undefined;
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  });
  if (rejected.every((r) => r !== undefined)) return rejected;
  const db = openReadonlyDb();
  try {
    db.run("PRAGMA query_only = 1");
    return opts.statements.map(
      (s, i) => rejected[i] ?? executeQueryOnDb(db, { ...s, root: opts.root }),
    );
  } finally {
    closeDb(db, { readonly: true });
  }
}

function resolveBucketizer(
  groupBy: GroupByMode,
  root: string,
): { fn: Bucketizer } | ExecuteQueryError {
  if (groupBy === "owner") {
    const fn = loadCodeowners(root);
    if (fn === null) {
      return {
        error:
          "--group-by owner: no CODEOWNERS file found (looked in .github/CODEOWNERS, CODEOWNERS, docs/CODEOWNERS).",
      };
    }
    return { fn };
  }
  if (groupBy === "package") {
    return { fn: makePackageBucketizer(discoverWorkspaceRoots(root)) };
  }
  return { fn: (path: string) => firstDirectory(path) };
}
