import { openCodemapDatabase } from "../sqlite-db";
import type { CodemapDatabase } from "../sqlite-db";
import { resolveMergeBase, withWorktreeSnapshot } from "./audit-cache";
import { makeWorktreeReindex } from "./audit-engine";
import { findMissingData } from "./missing-data";
import {
  getQueryRecipeCatalogEntry,
  listQueryRecipeCatalog,
} from "./query-recipes";
import type { QueryRecipeCatalogEntry } from "./query-recipes";
import { resolveRecipeParams } from "./recipe-params";
import type {
  RecipeParamValues,
  ResolvedRecipeParamValue,
} from "./recipe-params";
import type { RecipeMeasure } from "./recipes-loader";
import { sqlSources } from "./sql-sources";

const MIN_COMPARED = 20;

const TABLES_WITHOUT_A_BASE: ReadonlySet<string> = new Set([
  "coverage",
  "file_churn",
]);

interface MeasuringRecipe {
  id: string;
  measure: RecipeMeasure;
  sql: string;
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
  const noLimits = Object.fromEntries(
    (entry.params ?? []).flatMap(({ name, no_limit }) =>
      no_limit === undefined ? [] : [[name, no_limit]],
    ),
  );
  return {
    id,
    measure: entry.measure,
    sql: entry.sql,
    listed: boundSql(entry, params, root),
    everything: boundSql(entry, { ...params, ...noLimits }, root),
  };
}

function boundSql(
  { id, sql, params }: QueryRecipeCatalogEntry,
  provided: RecipeParamValues | undefined,
  root: string,
): string {
  const resolved = resolveRecipeParams({
    recipeId: id,
    declared: params,
    provided,
    projectRoot: root,
  });
  if (!resolved.ok) throw new Error(resolved.error);
  let last = 0;
  return sql.replace(
    /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:""|[^"])*"|`[^`]*`|\[[^\]]*\]|;|\?(\d*)/g,
    (token, number?: string) => {
      if (token === ";") return "";
      if (number === undefined) return token;
      last = number === "" ? last + 1 : Number(number);
      return `(${literal(resolved.values[last - 1] ?? null)})`;
    },
  );
}

function literal(value: ResolvedRecipeParamValue): string {
  if (value === null) return "NULL";
  return typeof value === "number" ? String(value) : quoteText(value);
}

const quoteText = (text: string): string => `'${text.replaceAll("'", "''")}'`;

function measureSql(
  { measure, listed, everything }: MeasuringRecipe,
  { position, base }: { position: boolean; base: boolean },
): string {
  const thing = thingSql("listed", measure);
  const each = thingSql("everything", measure);
  const tables = [
    `listed AS (
SELECT * FROM (
${listed}
) LIMIT -1)`,
    `measured AS MATERIALIZED (
SELECT ${each.path} AS path, ${each.name} AS name, ${each.value} AS value, ${each.inTests} AS in_tests
FROM (
${everything}
) AS everything)`,
  ];
  const columns = ["listed.*", `${quoteText(measure.column)} AS measured`];
  const joins: string[] = [];
  if (position) {
    tables.push(positionsSql("in_tests"));
    columns.push(
      "position_pct",
      `compared || ${quoteText(` ${measure.things} `)}
    || CASE WHEN positions.in_tests THEN 'in tests' ELSE 'outside tests' END
    || CASE WHEN compared < ${MIN_COMPARED} THEN ', a position needs ${MIN_COMPARED}' ELSE '' END AS compared_with`,
    );
    joins.push(
      `LEFT JOIN positions ON positions.value = ${thing.value} AND positions.in_tests = (${thing.inTests})`,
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
SELECT ${group}, value, compared,
  CASE WHEN compared >= ${MIN_COMPARED} THEN 1000 * smaller / compared / 10.0 END AS position_pct
FROM (
  SELECT ${group}, value,
    SUM(COUNT(*)) OVER (PARTITION BY ${group} ORDER BY value) - COUNT(*) AS smaller,
    SUM(COUNT(*)) OVER (PARTITION BY ${group}) AS compared
  FROM measured WHERE value IS NOT NULL GROUP BY ${group}, value
))`;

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
SELECT measure, value, position_pct FROM positions`,
    )
    .all();
  const positions = new Map(
    rows.map((row) => [`${row.measure} ${row.value}`, row.position_pct]),
  );
  return (measure, value) => positions.get(`${measure} ${value}`) ?? null;
}

function thingSql(rows: string, { column, path, name }: RecipeMeasure) {
  const of = (name: string) => `${rows}."${name.replaceAll('"', '""')}"`;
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
  const currentOnly = sqlSources(recipe.sql).find(
    ({ table, isOptional }) => !isOptional && TABLES_WITHOUT_A_BASE.has(table),
  );
  if (currentOnly !== undefined) {
    throw new Error(
      `codemap: recipe "${recipe.id}" has no base value: it reads ${currentOnly.table}, which Codemap has for the current code only.`,
    );
  }
  const commit = resolveMergeBase(ref, root);
  if ("error" in commit) throw baseError(commit.error);
  const values = await withWorktreeSnapshot(
    {
      projectRoot: root,
      sha: commit.sha,
      reindex: makeWorktreeReindex({
        pinDatabaseToCache: true,
        headRoot: root,
      }),
    },
    (entry) => {
      const db = openCodemapDatabase(entry.dbPath);
      try {
        db.run("PRAGMA query_only = 1");
        const blind = findMissingData(db, {
          sql: recipe.sql,
          recipeId: recipe.id,
          bindValues: [],
        }).find(({ isBlind }) => isBlind);
        if (blind !== undefined) {
          throw new Error(
            `codemap: no base value: the index of ${ref} follows the config of that commit. ${blind.message}`,
          );
        }
        const { path, name, value } = thingSql("everything", recipe.measure);
        return db
          .query<{ path: string; name: string; value: number | null }>(
            `SELECT ${path} AS path, ${name} AS name, ${value} AS value FROM (
${recipe.everything}
) AS everything GROUP BY 1, 2 HAVING COUNT(*) = 1`,
          )
          .all()
          .map((row) => [row.path, row.name, row.value]);
      } finally {
        db.close();
      }
    },
  );
  if ("error" in values) throw baseError(values.error);
  return values;
}

const baseError = (message: string): Error =>
  new Error(message.replace(/^codemap audit: /, "codemap: "));
