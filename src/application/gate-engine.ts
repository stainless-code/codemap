import type { GateConfig } from "../config";
import {
  filterRowsByChangedFiles,
  getFilesChangedSince,
  PATH_COLUMNS,
} from "../git-changed";
import { openCodemapDatabase } from "../sqlite-db";
import type { CodemapDatabase } from "../sqlite-db";
import { makeWorktreeReindex } from "./audit-engine";
import {
  getOrPopulateWorktree,
  gitSpawnEnv,
  resolveMergeBase,
} from "./audit-worktree";
import { attachActions, executeQuery } from "./query-engine";
import {
  getQueryRecipeActionsRendered,
  getQueryRecipeIdentity,
  getQueryRecipeParams,
  getQueryRecipeSql,
} from "./query-recipes";
import { resolveRecipeParams } from "./recipe-params";
import { validateRecipeSql } from "./recipes-loader";
import { queryRowKey } from "./row-identity";

function evaluateGate(
  gate: GateConfig,
  root: string,
  baseDb: CodemapDatabase | undefined,
  changedFiles: Set<string> | undefined,
) {
  const { name, level, recipe, params } = gate;
  const max = gate.max ?? 0;
  const sql = recipe === undefined ? gate.sql : getQueryRecipeSql(recipe);
  if (sql === undefined)
    throw new Error(`Gate "${name}" recipe: unknown recipe "${recipe}".`);

  const source = recipe === undefined ? "sql" : "recipe";
  let bindValues;
  if (recipe === undefined) {
    try {
      validateRecipeSql(name, "gates config", sql);
    } catch (error) {
      throw new Error(
        `Gate "${name}" sql: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  } else {
    const resolved = resolveRecipeParams({
      recipeId: recipe,
      declared: getQueryRecipeParams(recipe),
      provided: params,
    });
    if (!resolved.ok)
      throw new Error(`Gate "${name}" params: ${resolved.error}`);
    bindValues = resolved.values;
  }

  const result = executeQuery({ sql, root, bindValues });
  if ("error" in result)
    throw new Error(`Gate "${name}" ${source}: ${result.error}`);
  if (!Array.isArray(result))
    throw new Error(`Gate "${name}" ${source}: expected a row array.`);
  let rows = result;
  if (gate.scope === "introduced" && baseDb !== undefined) {
    try {
      const identity =
        recipe === undefined ? undefined : getQueryRecipeIdentity(recipe);
      const baseRows = baseDb.query(sql).all(...(bindValues ?? []));
      const baseKeys = new Set(
        baseRows.map((row) => queryRowKey(row, identity)),
      );
      rows = rows.filter((row) => !baseKeys.has(queryRowKey(row, identity)));
    } catch (error) {
      throw new Error(
        `Gate "${name}" comparison: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  if (gate.scope === "changed" && changedFiles !== undefined) {
    // Query's changed-file filter preserves rows without paths. Gates require a match.
    const located = rows.filter(
      (row) =>
        typeof row === "object" &&
        row !== null &&
        PATH_COLUMNS.some(
          (column) =>
            column in row && typeof Reflect.get(row, column) === "string",
        ),
    );
    rows = filterRowsByChangedFiles(located, changedFiles);
  }
  if (recipe !== undefined) {
    const actions = getQueryRecipeActionsRendered(recipe, params);
    if (actions !== undefined && actions.length > 0) {
      rows = rows.map((row) => attachActions(row, actions));
    }
  }
  const count = rows.length;
  const status = count > max ? "fail" : "pass";
  return { name, level, status, count, max, rows };
}

export async function runGates(
  config: readonly GateConfig[],
  root: string,
  base?: string,
) {
  const introduced = config.find((gate) => gate.scope === "introduced");
  const changed = config.find((gate) => gate.scope === "changed");
  const scoped = introduced ?? changed;
  let changedFiles: Set<string> | undefined;
  let baseDb: CodemapDatabase | undefined;
  try {
    if (scoped !== undefined) {
      if (base === undefined) {
        throw new Error(
          `Gate "${scoped.name}" scope "${scoped.scope}" requires --base <ref>.`,
        );
      }
      const resolved = resolveMergeBase(base, root);
      if ("error" in resolved) {
        throw new Error(
          `Gate "${scoped.name}": ${resolved.error.replace(/^codemap audit: /, "")}`,
        );
      }
      if (changed !== undefined) {
        const files = getFilesChangedSince(resolved.sha, root, gitSpawnEnv());
        if (!files.ok)
          throw new Error(
            `Gate "${changed.name}": ${files.error.replace(/^--changed-since/, "--base")}`,
          );
        changedFiles = files.files;
      }
      if (introduced !== undefined) {
        const entry = await getOrPopulateWorktree({
          projectRoot: root,
          sha: resolved.sha,
          reindex: makeWorktreeReindex({ pinDatabaseToCache: true }),
        });
        if ("error" in entry) {
          throw new Error(
            `Gate "${introduced.name}" --base: ${entry.error.replace(/^codemap audit: /, "")}`,
          );
        }
        baseDb = openCodemapDatabase(entry.dbPath);
        baseDb.run("PRAGMA query_only = 1");
      }
    }

    const gates = config.map((gate) =>
      evaluateGate(gate, root, baseDb, changedFiles),
    );
    const failed = gates.filter((gate) => gate.status === "fail");
    const status = failed.some((gate) => gate.level === "error")
      ? "fail"
      : failed.length > 0
        ? "warn"
        : "pass";
    return { status, gates };
  } finally {
    baseDb?.close();
  }
}
