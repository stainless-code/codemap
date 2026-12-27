import { diffRows } from "../diff-rows";
import { PATH_COLUMNS } from "../git-changed";
import type { LoadedRecipe, RecipeGroup } from "./recipes-loader";
import { queryRowKey } from "./row-identity";

function groupOf(row: unknown, { column }: RecipeGroup): unknown {
  if (typeof row !== "object" || row === null || !Object.hasOwn(row, column)) {
    throw new Error(
      `The query result has no column "${column}", but the recipe's \`group:\` names it.`,
    );
  }
  return Reflect.get(row, column);
}

export interface FindingCount {
  count: number;
  counted?: string;
}

const amount = (count: number, noun: string): string =>
  `${count} ${noun}${count === 1 ? "" : "s"}`;

export function countFindings(
  rows: readonly unknown[],
  group: RecipeGroup | undefined,
): FindingCount {
  if (group === undefined) return { count: rows.length };
  const groups = rows.map((row) => groupOf(row, group));
  const named = groups.filter((value) => value !== null);
  const rowsWithoutGroup = groups.length - named.length;
  const count = new Set(named).size + rowsWithoutGroup;
  return {
    count,
    counted: `${amount(count, group.noun)}, ${amount(rows.length, "row")}`,
  };
}

export function countFindingsSql(
  table: string,
  group: RecipeGroup | undefined,
): string {
  if (group === undefined) return "COUNT(*)";
  const column = `${table}."${group.column.replaceAll('"', '""')}"`;
  return `COUNT(DISTINCT ${column}) + COUNT(*) - COUNT(${column})`;
}

const PATH_COLUMNS_OF_RECIPE: Readonly<Record<string, readonly string[]>> = {
  "call-path": ["caller_name", "callee_name"],
  "copies-of-file": ["copy_file"],
  "rule-violations": ["matched_value"],
  "type-ancestors": ["ancestor_file_path"],
  "type-descendants": ["descendant_file_path"],
};

export const pathColumnsOf = (recipeId: string | undefined): string[] => [
  ...PATH_COLUMNS,
  ...(PATH_COLUMNS_OF_RECIPE[recipeId ?? ""] ?? []),
];

export function findIntroducedRows(
  baseRows: readonly unknown[],
  rows: readonly unknown[],
  recipe: Pick<LoadedRecipe, "id" | "identity" | "group"> | undefined,
  readMovedFiles: () => ReadonlyMap<string, string>,
): unknown[] {
  const keyOf = (row: unknown) => queryRowKey(row, recipe?.identity);
  const group = recipe?.group;

  const compare = (before: readonly unknown[]) => {
    if (group === undefined) return diffRows(before, rows, keyOf);
    const sameGroup = diffRows(before, rows, (row) =>
      JSON.stringify([keyOf(row), groupOf(row, group)]),
    );
    return diffRows(sameGroup.removed, sameGroup.added, keyOf);
  };
  const { added, removed } = compare(baseRows);
  if (added.length === 0 || removed.length === 0) return added;
  const moved = readMovedFiles();
  if (moved.size === 0) return added;
  const columns = pathColumnsOf(recipe?.id);
  return compare(baseRows.map((row) => withPathsNow(row, columns, moved)))
    .added;
}

function withPathsNow(
  row: unknown,
  columns: readonly string[],
  moved: ReadonlyMap<string, string>,
): unknown {
  if (typeof row !== "object" || row === null) return row;
  const paths = columns.flatMap((column) => {
    const path = moved.get(String(Reflect.get(row, column)));
    return path === undefined ? [] : [[column, path]];
  });
  return { ...row, ...Object.fromEntries(paths) };
}
