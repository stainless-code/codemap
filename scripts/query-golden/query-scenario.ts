import {
  findHitsOfRecipe,
  withQueryTables,
} from "../../src/application/hits-table";
import { queryRows } from "../../src/application/index-engine";
import { getQueryRecipeParams } from "../../src/application/query-recipes";
import { resolveGoldenQuery } from "./resolve-golden-query";
import type { GoldenScenario } from "./schema";

export async function queryScenario(
  scenario: GoldenScenario,
  root: string,
): Promise<unknown[]> {
  const { recipe } = scenario;
  const { sql, bindValues } = resolveGoldenQuery(scenario);
  const params =
    recipe === undefined ? undefined : getQueryRecipeParams(recipe);
  const hits = await findHitsOfRecipe({ sql, params, bindValues });
  return withQueryTables(sql, hits, () =>
    queryRows(sql, bindValues, { recipeId: recipe, root }),
  );
}
