import type { CodemapDatabase } from "../db";
import { findImpact } from "./impact-answer";
import {
  missingCallersWarnings,
  placeOf,
  uncheckedOfTarget,
} from "./impact-notes";
import { count, namePaths } from "./name-paths";
import type { QueryBindValue } from "./query-engine";
import type { RecipeParam } from "./recipes-loader";
import { readUserSql } from "./user-sql";

const USES_OF_PROPERTY = 500;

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
    .query<{ file_path: string; is_member: number; is_property: number }>(
      `SELECT file_path, kind IN ('getter', 'setter', 'property') AS is_property, parent_name IS NOT NULL OR kind IN ('method', 'getter', 'setter', 'property') AS is_member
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
  const usesWith = (values: readonly QueryBindValue[]) =>
    readUserSql<{ file_path: string; line_start: number }>(
      db,
      `SELECT file_path, line_start FROM (${sql.replace(/;\s*$/, "")}\n)`,
      values,
    ).map(placeOf);
  const allRows = bindValues.with(at("row_limit"), -1);
  const listed = new Set(usesWith(allRows));
  const isEmpty = listed.size === 0;
  const prefix = bindValues[at("path_prefix")];
  const everywhere =
    isEmpty && prefix
      ? usesWith(allRows.with(at("path_prefix"), "")).length
      : 0;
  if (everywhere > 0) {
    return [
      `No file under ${prefix} uses \`${name}\` of ${file}. Without \`path_prefix\` this list has ${count(everywhere, "use")}.`,
    ];
  }
  if (!isEmpty && !inFile.some(({ is_member }) => is_member === 1)) return [];
  const { target, answer, note, summary, ...impact } = findImpact(db, {
    target: name,
    inPath: file,
    direction: "up",
    depth: 1,
    limit: inFile.every(({ is_property }) => is_property === 1)
      ? USES_OF_PROPERTY
      : Number.MAX_SAFE_INTEGER,
  });
  if (target.is_private) {
    return [
      `Codemap can't tie any use to \`${name}\` of ${file}. ${answer} ${note}`,
    ];
  }
  const { matches, possible_calls, not_checked } = impact;
  const atLeast = summary.terminated_by === "limit" ? "at least " : "";
  const byName = matches.filter(({ by_name }) => by_name);
  const certain = matches.length - byName.length;
  const unlisted = byName
    .flatMap(({ file_path, line_start, call_lines }) =>
      (call_lines ?? [line_start ?? 1]).map((line) =>
        placeOf({ file_path, line_start: line }),
      ),
    )
    .filter(
      (place) => place.startsWith(String(prefix ?? "")) && !listed.has(place),
    );
  const unknown = uncheckedOfTarget(name, not_checked ?? {}, []);
  const found = isEmpty ? certain : 0;
  const doubts = [
    ...(found > 0
      ? [
          `\`impact\` for \`${name}\` finds ${atLeast}${count(found, "place")}, first in ${matches.find(({ by_name }) => !by_name)!.file_path}.`,
        ]
      : []),
    ...(unlisted.length > 0
      ? [
          `${atLeast && "At least "}${count(unlisted.length, "place")} ${unlisted.length === 1 ? "uses" : "use"} something with that name that codemap can't resolve, so it may be something else: ${namePaths(unlisted)}. Look at ${unlisted.length === 1 ? "it" : "them"}.`,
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
