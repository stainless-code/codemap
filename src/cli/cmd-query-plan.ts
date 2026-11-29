import { buildQueryPlan } from "../application/query-planner";
import type { QueryPlan } from "../application/query-planner";
import {
  getQueryRecipeCatalogEntry,
  getQueryRecipeParams,
  unknownQueryRecipeMessage,
} from "../application/query-recipes";
import type { RecipeParam } from "../application/query-recipes";
import {
  recipeParamValuesFromResolved,
  resolveRecipeParams,
} from "../application/recipe-params";
import type { RecipeParamValues } from "../application/recipe-params";
import { getDatabasePath } from "../runtime";
import { bootstrapCodemap } from "./bootstrap-codemap";
import { emitJsonError } from "./emit-tool-result";

export interface PrintPlanOpts {
  root: string;
  configFile: string | undefined;
  stateDir?: string | undefined;
  recipeId: string;
  recipeParams?: RecipeParamValues | undefined;
  json: boolean;
}

/**
 * `codemap query --recipe <id> --params … --print-plan` — show what a scoped
 * index would cover for this run, without indexing or executing the recipe.
 *
 * The JSON shape is fixed at `{anchor, mode, files}`; the human text also
 * names the recipe, the bound params, and whether the symbol match came from
 * the existing index or the text-scan fallback.
 */
export async function runPrintPlanCmd(opts: PrintPlanOpts): Promise<void> {
  try {
    await bootstrapCodemap(opts);
    const entry = getQueryRecipeCatalogEntry(opts.recipeId);
    if (entry === undefined) {
      fail(unknownQueryRecipeMessage(opts.recipeId), opts.json);
      return;
    }
    const declared = getQueryRecipeParams(opts.recipeId);
    const resolved = resolveRecipeParams({
      recipeId: opts.recipeId,
      declared,
      provided: opts.recipeParams,
    });
    if (!resolved.ok) {
      fail(resolved.error, opts.json);
      return;
    }
    const values = recipeParamValuesFromResolved(declared, resolved.values);
    const plan = buildQueryPlan({
      anchor: entry.anchor,
      params: values,
      sql: entry.sql,
      databasePath: getDatabasePath(),
    });
    if (opts.json) {
      console.log(
        JSON.stringify({
          anchor: plan.anchor,
          mode: plan.mode,
          files: plan.files,
        }),
      );
      return;
    }
    console.log(
      formatPlanText(opts.recipeId, entry.anchor, declared, values, plan),
    );
  } catch (err) {
    fail(
      `codemap query --print-plan: ${err instanceof Error ? err.message : String(err)}`,
      opts.json,
    );
  }
}

function fail(message: string, json: boolean): void {
  if (json) {
    emitJsonError(message);
    return;
  }
  console.error(message);
  process.exitCode = 1;
}

function formatPlanText(
  recipeId: string,
  anchor: QueryPlan["anchor"],
  declared: readonly RecipeParam[] | undefined,
  values: RecipeParamValues,
  plan: QueryPlan,
): string {
  const lines = [`recipe: ${recipeId}`, `anchor: ${anchor}`];
  const bound = (declared ?? [])
    .filter((param) => values[param.name] !== undefined)
    .map((param) => `${param.name}=${String(values[param.name])}`);
  lines.push(`params: ${bound.length > 0 ? bound.join(", ") : "(none)"}`);
  for (const value of plan.rejected) {
    lines.push(
      `note: anchor path ${JSON.stringify(value)} is outside the project root — it is not read and not planned.`,
    );
  }
  for (const value of plan.missing) {
    lines.push(
      `note: anchor path ${JSON.stringify(value)} is not a file in this project — it is not planned.`,
    );
  }
  if (plan.mode === "full") {
    lines.push(
      plan.fullReason === "no-anchor-value"
        ? "mode: full — no anchor value was supplied for this run, so the recipe reads the whole repo and needs a complete index."
        : "mode: full — whole-repo recipe; it needs a complete index, not a scoped one.",
    );
    return lines.join("\n");
  }
  lines.push(
    `mode: scoped (${plan.files.length} file${plan.files.length === 1 ? "" : "s"})`,
  );
  if (!plan.indexed) {
    lines.push(
      anchor === "symbol"
        ? "note: no index at the configured database path — symbol matches came from a text scan of the include set; one-hop neighbours were resolved on disk."
        : "note: no index at the configured database path — imports and importers were resolved from the files on disk.",
    );
  }
  if (plan.files.length === 0) {
    lines.push(
      "note: no file matched the anchor value, so a scoped index would need nothing.",
    );
  }
  for (const file of plan.files) lines.push(`  ${file}`);
  return lines.join("\n");
}
