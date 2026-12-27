import type { CodemapDatabase } from "../db";
import { findImpact } from "./impact-answer";
import { missingCallersWarnings, uncheckedOfTarget } from "./impact-notes";
import { count, namePaths } from "./name-paths";
import type { QueryBindValue } from "./query-engine";
import type { RecipeParam } from "./recipes-loader";
import { readUserSql } from "./user-sql";

const RECIPE = "find-symbol-references";

export function untiedUsesNotice(
  db: CodemapDatabase,
  {
    sql,
    recipeId,
    params = [],
    bindValues,
  }: {
    sql: string;
    recipeId: string | undefined;
    params?: readonly RecipeParam[] | undefined;
    bindValues: readonly QueryBindValue[];
  },
): string[] {
  if (recipeId !== RECIPE) return [];
  const at = (wanted: string): number =>
    params.findIndex(({ name }) => name === wanted);
  const name = String(bindValues[at("name")]);
  const file = String(bindValues[at("file_path")]);
  const definitions = db
    .query<{ file_path: string; is_member: number }>(
      `SELECT file_path, parent_name IS NOT NULL OR kind IN ('method', 'getter', 'setter', 'property') AS is_member
       FROM symbols WHERE name = ? ORDER BY file_path = ? DESC, file_path`,
    )
    .all(name, file);
  const inFile = definitions.filter(({ file_path }) => file_path === file);
  if (inFile.length === 0) {
    const others = [...new Set(definitions.map(({ file_path }) => file_path))];
    return [
      `${file} defines no \`${name}\`, so this list is empty.${others.length > 0 ? ` Defined in: ${namePaths(others)}.` : ""}`,
    ];
  }
  const usesWith = (values: readonly QueryBindValue[]): number =>
    readUserSql<{ n: number }>(
      db,
      `SELECT COUNT(*) AS n FROM (${sql.replace(/;\s*$/, "")}\n)`,
      values,
    )[0]!.n;
  const allRows = bindValues.with(at("row_limit"), -1);
  const isEmpty = usesWith(allRows) === 0;
  const prefix = bindValues[at("path_prefix")];
  const everywhere =
    isEmpty && prefix ? usesWith(allRows.with(at("path_prefix"), "")) : 0;
  if (everywhere > 0) {
    return [
      `No file under ${prefix} uses \`${name}\` of ${file}. Without \`path_prefix\` this list has ${count(everywhere, "use")}.`,
    ];
  }
  if (!isEmpty && !inFile.some(({ is_member }) => is_member === 1)) return [];
  const { matches, possible_calls, not_checked } = findImpact(db, {
    target: name,
    inPath: file,
    direction: "up",
    depth: 1,
  });
  const unknown = uncheckedOfTarget(name, not_checked ?? {}, []);
  const found = isEmpty ? matches.length : 0;
  const doubts = [
    ...(found > 0
      ? [
          `\`impact\` for \`${name}\` finds ${count(found, "place")}, first in ${matches[0]!.file_path}.`,
        ]
      : []),
    ...(possible_calls?.direct
      ? missingCallersWarnings({
          ...possible_calls,
          total: possible_calls.direct,
        })
      : []),
    ...(unknown.length > 0 ? [`${unknown.join(", and ")}.`] : []),
  ];
  if (!isEmpty && doubts.length === 0) return [];
  return [
    [
      isEmpty
        ? `Codemap can't tie any use to \`${name}\` of ${file}.`
        : `This list can miss uses of \`${name}\`.`,
      ...(doubts.length > 0
        ? doubts
        : ["It knows of no place that may use it."]),
      ...(unknown.length > 0 && inFile.some(({ is_member }) => is_member === 1)
        ? [`To see them, search the files for \`.${name}\`.`]
        : []),
    ].join(" "),
  ];
}
