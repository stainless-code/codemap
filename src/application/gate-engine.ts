import type { GateConfig } from "../config";
import { executeQuery } from "./query-engine";
import {
  getQueryRecipeActionsRendered,
  getQueryRecipeParams,
  getQueryRecipeSql,
} from "./query-recipes";
import { resolveRecipeParams } from "./recipe-params";
import { validateRecipeSql } from "./recipes-loader";

function evaluateGate(gate: GateConfig, root: string) {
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

  const rows = executeQuery({
    sql,
    root,
    bindValues,
    recipeActions:
      recipe === undefined
        ? undefined
        : getQueryRecipeActionsRendered(recipe, params),
  });
  if ("error" in rows)
    throw new Error(`Gate "${name}" ${source}: ${rows.error}`);
  if (!Array.isArray(rows))
    throw new Error(`Gate "${name}" ${source}: expected a row array.`);
  const count = rows.length;
  const status = count > max ? "fail" : "pass";
  return { name, level, status, count, max, rows };
}

export function runGates(config: readonly GateConfig[], root: string) {
  const gates = config.map((gate) => evaluateGate(gate, root));
  const failed = gates.filter((gate) => gate.status === "fail");
  const status = failed.some((gate) => gate.level === "error")
    ? "fail"
    : failed.length > 0
      ? "warn"
      : "pass";
  return { status, gates };
}
