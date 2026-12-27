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

export function findIntroducedRows(
  baseRows: readonly unknown[],
  rows: readonly unknown[],
  recipe: Pick<LoadedRecipe, "identity" | "group"> | undefined,
  readMovedFiles: () => ReadonlyMap<string, string>,
): unknown[] {
  const keyOf = (row: unknown) => queryRowKey(row, recipe?.identity);
  const group = recipe?.group;
  if (group === undefined) return diffRows(baseRows, rows, keyOf).added;

  const compare = (before: readonly unknown[]) => {
    const sameGroup = diffRows(before, rows, (row) =>
      JSON.stringify([keyOf(row), groupOf(row, group)]),
    );
    return diffRows(sameGroup.removed, sameGroup.added, keyOf);
  };
  const { added, removed } = compare(baseRows);
  if (added.length === 0 || removed.length === 0) return added;
  const moved = readMovedFiles();
  return compare(baseRows.map((row) => withPathsNow(row, moved))).added;
}

function withPathsNow(
  row: unknown,
  moved: ReadonlyMap<string, string>,
): unknown {
  if (typeof row !== "object" || row === null) return row;
  const paths = PATH_COLUMNS.flatMap((column) => {
    const path = moved.get(String(Reflect.get(row, column)));
    return path === undefined ? [] : [[column, path]];
  });
  return { ...row, ...Object.fromEntries(paths) };
}
