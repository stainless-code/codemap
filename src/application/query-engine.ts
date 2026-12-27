import { closeDb, openReadonlyDb } from "../db";
import { filterRowsByChangedFiles } from "../git-changed";
import {
  codeownersCandidates,
  discoverWorkspaceRoots,
  firstDirectory,
  groupRowsBy,
  loadCodeowners,
  makePackageBucketizer,
} from "../group-by";
import type { Bucketizer, GroupByMode } from "../group-by";
import type { CodemapDatabase } from "../sqlite-db";
import { hydrateEditRows } from "./edit-rows";
import { assertSingleQueryStatement, enrichQueryError } from "./query-errors";
import { getQueryRecipeGroup } from "./query-recipes";
import { assertAdHocSqlAllowed } from "./recipes-loader";
import { countFindings } from "./row-groups";
import { readUserSql } from "./user-sql";

export type QueryBindValue = string | number | bigint | null;

export interface ExecuteQueryOpts {
  sql: string;
  summary?: boolean;
  isMeasured?: boolean;
  changedFiles?: Set<string> | undefined;
  groupBy?: GroupByMode | undefined;
  recipeId?: string | null | undefined;
  bindValues?: QueryBindValue[] | undefined;
  adHoc?: boolean;
  root: string;
}

export type QueryResultPayload =
  | unknown[]
  | { count: number | null }
  | {
      group_by: GroupByMode;
      groups: unknown[];
    }
  | {
      group_by: GroupByMode;
      groups: Array<{ key: string; count: number | null }>;
    };

export interface ExecuteQueryError {
  error: string;
}

function rejectBeforeOpening(sql: string): ExecuteQueryError | undefined {
  try {
    assertAdHocSqlAllowed(sql);
    return undefined;
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

export function executeQuery(
  opts: ExecuteQueryOpts,
): QueryResultPayload | ExecuteQueryError {
  const rejected = rejectBeforeOpening(opts.sql);
  if (rejected !== undefined) return rejected;
  const db = openReadonlyDb();
  try {
    // Keep query_only as an additional guard on the read-only connection.
    db.run("PRAGMA query_only = 1");
    return executeQueryOnDb(db, opts);
  } finally {
    closeDb(db, { readonly: true });
  }
}

function executeQueryOnDb(
  db: CodemapDatabase,
  opts: ExecuteQueryOpts,
): QueryResultPayload | ExecuteQueryError {
  try {
    assertSingleQueryStatement(opts.sql);
    let rows = readUserSql(db, opts.sql, opts.bindValues);

    if (opts.changedFiles !== undefined) {
      rows = filterRowsByChangedFiles(rows, opts.changedFiles);
    }
    rows = hydrateEditRows(rows, db, {
      recipeId: opts.recipeId,
      root: opts.root,
    });

    const group = getQueryRecipeGroup(opts.recipeId);
    const countRows = (found: readonly unknown[]) =>
      countFindings(found, group).count;
    if (opts.groupBy !== undefined) {
      const bucketize = resolveBucketizer(opts.groupBy, opts.root);
      if ("error" in bucketize) return bucketize;

      const grouped = groupRowsBy(
        rows,
        bucketize.fn,
        bucketize.noBucketLabel,
        countRows,
      );

      if (opts.summary) {
        return {
          group_by: opts.groupBy,
          groups: grouped.map(({ key, count }) => ({
            key,
            count: opts.isMeasured === false ? null : count,
          })),
        };
      }
      return {
        group_by: opts.groupBy,
        groups: grouped,
      };
    }

    if (opts.summary) {
      return { count: opts.isMeasured === false ? null : countRows(rows) };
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
  const rejected = opts.statements.map((s) => rejectBeforeOpening(s.sql));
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

export function resolveBucketizer(
  groupBy: GroupByMode,
  root: string,
): { fn: Bucketizer; noBucketLabel: string } | ExecuteQueryError {
  if (groupBy === "owner") {
    const fn = loadCodeowners(root);
    if (fn === null) {
      return {
        error: `--group-by owner: no CODEOWNERS file found (looked in ${codeownersCandidates(root).join(", ")}).`,
      };
    }
    return { fn, noBucketLabel: "<no-owner>" };
  }
  const fn =
    groupBy === "package"
      ? makePackageBucketizer(discoverWorkspaceRoots(root))
      : firstDirectory;
  return { fn, noBucketLabel: "<unknown>" };
}
