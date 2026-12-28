import type { CodemapDatabase } from "../db";
import { formatCount } from "../format-count";
import type { QueryBindValue } from "./query-engine";
import type { RecipeParam } from "./recipes-loader";
import { readUserSql } from "./user-sql";

const UNITS: ReadonlyMap<string | undefined, string> = new Map([
  ["unimported-exports", "export"],
  ["exported-functions-without-callers", "function"],
]);

const MAX_MODULES = 3;
const FEW_NAMES = 10;

interface UnclearExport {
  name: string;
  defined_in: string;
  symbol_id: number;
  module: string;
  file_path: string;
  line_start: number;
}

const UNCLEAR_EXPORTS_SQL = `
WITH params(path_prefix, file_path, only_functions, without_tests) AS (SELECT ?, ?, ?, ?),
whole AS MATERIALIZED (
  SELECT u.module, u.file_path, u.line_start
  FROM module_object_uses u CROSS JOIN params p
  WHERE u.name = '*' AND NOT (p.without_tests AND u.file_path IN (SELECT path FROM test_files))
),
offered(module, path, name) AS (
  SELECT e.file_path, e.file_path, COALESCE(e.re_export_imported_name, e.name)
  FROM exports e
  WHERE e.file_path IN (SELECT module FROM whole)
    AND e.is_re_export = 0 AND e.is_default = 0 AND e.is_type_only = 0
  UNION
  SELECT from_file, to_file, to_name
  FROM re_export_chains
  WHERE from_file IN (SELECT module FROM whole) AND from_name != 'default'
)
SELECT s.id AS symbol_id, s.name, s.file_path AS defined_in, w.module, w.file_path, w.line_start
FROM offered o
CROSS JOIN params p
CROSS JOIN symbols s ON s.name = o.name AND s.file_path = o.path AND s.scope_local_id = 0
CROSS JOIN whole w ON w.module = o.module
WHERE s.is_exported = 1 AND s.kind NOT IN ('interface', 'type')
  AND (p.only_functions = 0 OR (
    s.kind = 'function' AND NOT EXISTS (SELECT 1 FROM calls c WHERE c.callee_symbol_id = s.id)
  ))
  AND substr(s.file_path, 1, length(p.path_prefix)) = p.path_prefix
  AND p.file_path IN ('', s.file_path)
  AND NOT EXISTS (
    SELECT 1 FROM (
      SELECT e.file_path, e.name FROM exports e
      WHERE e.file_path = s.file_path AND e.is_re_export = 0
        AND COALESCE(e.re_export_imported_name, e.name) = s.name
      UNION ALL
      SELECT r.from_file, r.from_name FROM re_export_chains r
      WHERE r.to_file = s.file_path
        AND r.to_name IN (s.name, IIF(s.is_default_export = 1, 'default', s.name))
    ) o
    WHERE EXISTS (
      SELECT 1 FROM import_specifiers i
      CROSS JOIN imports ON imports.id = i.import_id AND imports.resolved_path = o.file_path
      WHERE i.imported_name = o.name
    ) OR EXISTS (
      SELECT 1 FROM module_object_uses u WHERE u.module = o.file_path AND u.name = o.name
    )
  )
ORDER BY w.file_path, w.line_start, w.module, s.file_path, s.line_start`;

export function unclearExportsNotice(
  db: CodemapDatabase,
  {
    recipeId,
    params = [],
    bindValues,
  }: {
    recipeId: string | undefined;
    params?: readonly RecipeParam[] | undefined;
    bindValues: readonly QueryBindValue[];
  },
): string[] {
  const unit = UNITS.get(recipeId);
  if (unit === undefined) return [];
  const valueOf = (wanted: string): QueryBindValue | undefined =>
    bindValues[params.findIndex(({ name }) => name === wanted)];
  const prefix = valueOf("path_prefix") ?? "";
  const file = valueOf("file_path") || "";
  if (file && !db.query("SELECT 1 FROM files WHERE path = ?").get(file)) {
    return [
      `${file} isn't in the index, so this empty list says nothing about it. Check the path. For a folder use \`path_prefix\`.`,
    ];
  }
  const offers = readUserSql<UnclearExport>(db, UNCLEAR_EXPORTS_SQL, [
    prefix,
    file,
    Number(unit === "function"),
    Number(valueOf("count_test_imports") === 0),
  ]);
  if (offers.length === 0) return [];
  const unclear = [
    ...Map.groupBy(offers, ({ symbol_id }) => symbol_id).values(),
  ].map(([first]) => first!);
  const modules = [...Map.groupBy(unclear, ({ module }) => module)].sort(
    ([, a], [, b]) => b.length - a.length,
  );
  const total = unclear.length;
  const isFile =
    file !== "" || unclear.every(({ defined_in }) => defined_in === prefix);
  const areNamed = isFile || total <= FEW_NAMES;
  const shown = areNamed ? modules : modules.slice(0, MAX_MODULES);
  const places = shown.map(([module, rows]) => {
    const { file_path, line_start } = rows[0]!;
    const names = areNamed
      ? `: ${rows.map(({ name }) => name).join(", ")}`
      : "";
    return `${module} (${formatCount(rows.length)}${names}) in ${file_path}:${line_start}`;
  });
  const inOthers = total - shown.flatMap(([, rows]) => rows).length;
  const others = modules.length - shown.length;
  return [
    `${formatCount(total)} ${total === 1 ? `${unit} is` : `${unit}s are`} left out that may be unused. The code hands on the whole module as an object, so Codemap can't tell what is used of it: ${places.join(", ")}${others > 0 ? ` and ${formatCount(inOthers)} in ${formatCount(others)} more ${others === 1 ? "module" : "modules"}` : ""}.`,
  ];
}
