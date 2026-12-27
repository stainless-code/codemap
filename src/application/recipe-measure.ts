import type { CodemapUserConfig } from "../config";
import { movedPaths, readFilesChangedToWorkingTree } from "../git-changed";
import { getCodemapConfig } from "../runtime";
import type { CodemapDatabase } from "../sqlite-db";
import { resolveMergeBase } from "./base-cache";
import { withBaseIndex } from "./base-index";
import { readsFileMentions } from "./file-mentions";
import { changedSettings } from "./gate-changes";
import { readBaseSource, unusableBaseConfig } from "./gate-source";
import { fillTablesOfCommit, readsHits } from "./hits-table";
import type { RecipeRun } from "./hits-table";
import { findMissingData, whyNoBase } from "./missing-data";
import { enrichQueryError, measureAlias } from "./query-errors";
import {
  getQueryRecipeCatalogEntry,
  listQueryRecipeCatalog,
} from "./query-recipes";
import type { QueryRecipeCatalogEntry } from "./query-recipes";
import { noLimits, resolveRecipeParams } from "./recipe-params";
import type {
  RecipeParamValues,
  ResolvedRecipeParamValue,
} from "./recipe-params";
import type { RecipeMeasure } from "./recipes-loader";

const MIN_COMPARED = 20;

interface MeasuringRecipe extends RecipeRun {
  id: string;
  measure: RecipeMeasure;
  things: string;
  listed: string;
  everything: string;
}

export interface MeasureQuery {
  sql: string;
  bindValues: ResolvedRecipeParamValue[];
}

export async function buildMeasureQuery(opts: {
  recipeId: string;
  params: RecipeParamValues | undefined;
  position: boolean;
  base: string | undefined;
  root: string;
}): Promise<MeasureQuery> {
  const { position, base, root } = opts;
  const recipe = readMeasuringRecipe(opts.recipeId, opts.params, root);
  const sql = measureSql(recipe, { position, base: base !== undefined });
  if (base === undefined) return { sql, bindValues: [] };
  const baseValues = await readBaseValues(recipe, base, root);
  return { sql, bindValues: [JSON.stringify(baseValues)] };
}

function readMeasuringRecipe(
  id: string,
  params: RecipeParamValues | undefined,
  root: string,
): MeasuringRecipe {
  const entry = getQueryRecipeCatalogEntry(id);
  if (entry?.measure === undefined) {
    const measuring = listQueryRecipeCatalog()
      .filter(({ measure }) => measure !== undefined)
      .map((recipe) => recipe.id);
    throw new Error(
      `codemap: recipe "${id}" measures nothing, so its rows have no position and no base value. These recipes do: ${measuring.join(", ")}.`,
    );
  }
  const values = boundValues(entry, params, root);
  const otherThings = entry.params?.find(
    ({ things }, index) => things !== undefined && values[index] === 1,
  )?.things;
  return {
    id,
    measure: entry.measure,
    sql: entry.sql,
    params: entry.params,
    bindValues: values,
    things: otherThings ?? entry.measure.things,
    listed: withLiterals(entry.sql, values),
    everything: withLiterals(
      entry.sql,
      boundValues(entry, { ...params, ...noLimits(entry.params) }, root),
    ),
  };
}

function boundValues(
  { id, params }: QueryRecipeCatalogEntry,
  provided: RecipeParamValues | undefined,
  root: string,
): ResolvedRecipeParamValue[] {
  const resolved = resolveRecipeParams({
    recipeId: id,
    declared: params,
    provided,
    projectRoot: root,
  });
  if (!resolved.ok) throw new Error(resolved.error);
  return resolved.values;
}

function withLiterals(
  sql: string,
  values: readonly ResolvedRecipeParamValue[],
): string {
  let highest = 0;
  return sql.replace(
    /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:""|[^"])*"|`[^`]*`|\[[^\]]*\]|;|\?(\d*)/g,
    (token, number?: string) => {
      if (token === ";") return "";
      if (number === undefined) return token;
      const index = number === "" ? highest + 1 : Number(number);
      highest = Math.max(highest, index);
      return `(${literal(values[index - 1] ?? null)})`;
    },
  );
}

function literal(value: ResolvedRecipeParamValue): string {
  if (value === null) return "NULL";
  return typeof value === "number" ? String(value) : quoteText(value);
}

const quoteName = (name: string): string => `"${name.replaceAll('"', '""')}"`;

const quoteText = (text: string): string => `'${text.replaceAll("'", "''")}'`;

function measureSql(
  { id, measure, things, listed, everything }: MeasuringRecipe,
  { position, base }: { position: boolean; base: boolean },
): string {
  const thing = thingSql("listed", measure);
  const each = thingSql(measureAlias(id), measure);
  const tables = [
    `listed AS (
SELECT * FROM (
${listed}
) LIMIT -1)`,
    `measured AS MATERIALIZED (
SELECT ${each.path} AS path, ${each.name} AS name, ${each.value} AS value, ${each.inTests} AS in_tests
FROM (
${everything}
) AS ${quoteName(measureAlias(id))})`,
  ];
  const columns = ["listed.*", `${quoteText(measure.column)} AS measured`];
  const joins: string[] = [];
  if (position) {
    const thingsInGroup = `${quoteText(things)} || CASE WHEN groups.in_tests THEN ' in tests' ELSE ' outside tests' END`;
    tables.push(positionsSql("in_tests"));
    columns.push(
      `${POSITION_SQL} AS position_pct`,
      `CASE WHEN compared >= ${MIN_COMPARED}
    THEN compared || ' ' || ${thingsInGroup}
    ELSE ${thingsInGroup} || ': ' || compared || ', a position needs ${MIN_COMPARED}' END AS compared_with`,
    );
    joins.push(
      `LEFT JOIN groups ON groups.in_tests = (${thing.inTests})`,
      `LEFT JOIN positions ON positions.value = ${thing.value} AND positions.in_tests = groups.in_tests`,
    );
  }
  if (base) {
    tables.push(`base_values AS MATERIALIZED (
SELECT value ->> 0 AS path, value ->> 1 AS name, value ->> 2 AS value FROM json_each(?)
WHERE (value ->> 0, value ->> 1) IN (
  SELECT path, name FROM measured GROUP BY path, name HAVING COUNT(*) = 1
))`);
    columns.push("base_values.value AS base_value");
    joins.push(
      `LEFT JOIN base_values ON base_values.path = ${thing.path} AND base_values.name = ${thing.name}`,
    );
  }
  return `WITH ${tables.join(",\n")}
SELECT ${columns.join(",\n  ")}
FROM listed
${joins.join("\n")}`;
}

const positionsSql = (group: string): string => `positions AS (
SELECT ${group}, value,
  SUM(COUNT(*)) OVER (PARTITION BY ${group} ORDER BY value) - COUNT(*) AS smaller
FROM measured WHERE value IS NOT NULL GROUP BY ${group}, value),
groups AS (
SELECT ${group}, COUNT(value) AS compared FROM measured GROUP BY ${group})`;

const POSITION_SQL = `CASE WHEN compared >= ${MIN_COMPARED} THEN 1000 * smaller / compared / 10.0 END`;

type FunctionMeasure = "cognitive_complexity" | "lines";

export function readFunctionPositions(
  db: CodemapDatabase,
): (measure: FunctionMeasure, value: number | null) => number | null {
  const rows = db
    .query<{ measure: string; value: number; position_pct: number | null }>(
      `WITH functions AS MATERIALIZED (
  SELECT body_line_count, cognitive_complexity FROM symbols
  WHERE body_line_count IS NOT NULL AND file_path NOT IN (SELECT path FROM test_files)
),
measured AS (
  SELECT 'lines' AS measure, body_line_count AS value FROM functions
  UNION ALL
  SELECT 'cognitive_complexity', cognitive_complexity FROM functions
),
${positionsSql("measure")}
SELECT measure, value, ${POSITION_SQL} AS position_pct FROM positions JOIN groups USING (measure)`,
    )
    .all();
  const positions = new Map(
    rows.map((row) => [`${row.measure} ${row.value}`, row.position_pct]),
  );
  return (measure, value) => positions.get(`${measure} ${value}`) ?? null;
}

function thingSql(rows: string, { column, path, name }: RecipeMeasure) {
  const of = (name: string) => `${quoteName(rows)}.${quoteName(name)}`;
  return {
    value: of(column),
    path: of(path),
    name: name === undefined ? "''" : `COALESCE(${of(name)}, '')`,
    inTests: `${of(path)} IN (SELECT path FROM test_files)`,
  };
}

async function readBaseValues(
  recipe: MeasuringRecipe,
  ref: string,
  root: string,
): Promise<unknown[][]> {
  const reason = whyNoBase(recipe.sql);
  if (reason !== undefined) {
    throw new Error(
      `codemap: recipe "${recipe.id}" has no base value: ${reason}.`,
    );
  }
  const commit = resolveMergeBase(ref, root);
  if ("error" in commit) throw baseError(commit.error);
  const { sha } = commit;
  const userConfig = await readSameSettings(sha);
  const readBase = async (
    db: CodemapDatabase,
    baseRoot: string,
    databasePath: string,
    unwritten: readonly string[],
  ) => {
    const blind = findMissingData(db, {
      sql: recipe.sql,
      recipeId: recipe.id,
      bindValues: [],
    }).find(({ isBlind }) => isBlind);
    if (blind !== undefined) {
      throw new Error(`codemap: no base value. ${blind.message}`);
    }
    await fillTablesOfCommit(recipe, {
      sha,
      userConfig,
      root: baseRoot,
      databasePath,
      db,
      unwritten,
    });
    return readValues(db, recipe);
  };
  const values = await withBaseIndex(
    {
      sha,
      userConfig,
      withAllFiles: readsHits(recipe.sql) || readsFileMentions(recipe.sql),
    },
    readBase,
  );
  if ("error" in values) throw baseError(values.error);
  const moved = movedPaths(readFilesChangedToWorkingTree(sha, root).files);
  return values.map(({ path, name, value }) => [
    moved.get(path) ?? path,
    name,
    value,
  ]);
}

async function readSameSettings(sha: string): Promise<CodemapUserConfig> {
  const { root, stateDir, origin } = getCodemapConfig();
  const { configFile, overrides, user } = origin;
  const base = await readBaseSource(sha, {
    root,
    stateDir,
    configFile,
    overrides,
  }).catch((error: unknown) => {
    throw new Error(
      `codemap: no base value: ${unusableBaseConfig(sha, error)}`,
    );
  });
  const changed = changedSettings(root, base.config, user);
  if (changed.length > 0) {
    throw new Error(
      `codemap: no base value: the merge base ${sha.slice(0, 10)} has other settings (${changed.join(", ")}), so the values can't be compared.`,
    );
  }
  return base.config;
}

interface BaseValue {
  path: string;
  name: string;
  value: number | null;
}

function readValues(
  db: CodemapDatabase,
  { id, measure, everything }: MeasuringRecipe,
): BaseValue[] {
  const { path, name, value } = thingSql(measureAlias(id), measure);
  const sql = `SELECT ${path} AS path, ${name} AS name, ${value} AS value FROM (
${everything}
) AS ${quoteName(measureAlias(id))} GROUP BY 1, 2 HAVING COUNT(*) = 1`;
  try {
    return db.query<BaseValue>(sql).all();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(enrichQueryError(message, db, sql));
  }
}

const baseError = (message: string): Error => new Error(`codemap: ${message}`);
