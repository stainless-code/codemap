import { CALLS_AST_ONLY_SQL } from "../db";
import type { CodemapDatabase } from "../db";
import type { Declaration } from "./change-declarations";
import { ENTRY_NAME_SQL } from "./change-exports";
import { createClassMembers } from "./class-members";
import { CALLS_ON_UNKNOWN_CLASS_SQL } from "./impact-engine";

export interface CallPlace {
  file_path: string;
  line_start: number;
}

export interface Uses {
  places: CallPlace[];
  test_files: string[];
  files_outside_change: number;
  through: string[];
}

interface UseRecord {
  symbol_id: number;
  file_path: string;
  line_start: number;
  in_tests: number;
}

const IS_IMPORT_SQL = `EXISTS (
      SELECT 1 FROM import_specifiers i
      WHERE i.file_path = r.file_path
        AND (i.line = r.line_start AND i.column_start = r.column_start
          OR i.imported_line = r.line_start AND i.imported_column = r.column_start)
    )`;

const BOUND_USES_SQL = `
  SELECT used.id AS symbol_id, r.file_path, r.line_start
  FROM wanted
  CROSS JOIN symbols used ON used.id = wanted.id
  CROSS JOIN bindings b ON b.resolved_symbol_id = used.id
  CROSS JOIN "references" r ON r.id = b.reference_id
  WHERE NOT ${IS_IMPORT_SQL}
    AND NOT EXISTS (
      SELECT 1 FROM exports e
      WHERE e.file_path = r.file_path
        AND (e.local_line = r.line_start AND e.local_column = r.column_start
          OR e.line_start = r.line_start AND e.column_start = r.column_start)
    )
  UNION
  SELECT c.callee_symbol_id, c.file_path, c.line_start
  FROM wanted
  CROSS JOIN calls c ON c.callee_symbol_id = wanted.id
  WHERE ${CALLS_AST_ONLY_SQL} AND c.callee_resolution_kind IS NOT 'library'`;

const USES_AFTER_IMPORT_CALL_REQUIRE_OR_STAR_SQL = `
  SELECT o.id AS symbol_id, r.file_path, r.line_start
  FROM offers o
  CROSS JOIN loads l ON l.resolved_path = o.file_path
  CROSS JOIN "references" r
    ON r.name = o.name AND r.file_path = l.file_path AND r.is_write = 0
  LEFT JOIN bindings b ON b.reference_id = r.id
  LEFT JOIN symbols target ON target.id = b.resolved_symbol_id
  WHERE target.id IS NULL
    OR target.file_path = r.file_path AND target.kind IN ('const', 'let', 'var')
  UNION
  SELECT o.id, d.file_path, d.line_start
  FROM offers o
  CROSS JOIN dynamic_imports d ON d.resolved_path = o.file_path
  WHERE o.name = 'default'`;

const USES_BY_PACKAGE_NAME_SQL = `
  SELECT o.id AS symbol_id, r.file_path, r.line_start
  FROM (
    SELECT DISTINCT o.id, o.name, ${ENTRY_NAME_SQL} AS entry
    FROM offers o CROSS JOIN package_entries e ON e.file_path = o.file_path
    WHERE e.kind = 'export'
  ) o
  CROSS JOIN imports m ON m.source = o.entry AND m.resolved_path IS NULL
  CROSS JOIN import_specifiers s ON s.import_id = m.id AND s.imported_name = o.name
  CROSS JOIN "references" r
    ON r.name = s.local_name AND r.file_path = m.file_path AND r.is_write = 0
  WHERE NOT ${IS_IMPORT_SQL}`;

export const OFFERS_SQL = `WITH wanted(id) AS (SELECT value FROM json_each(?)),
offers(id, name, file_path) AS MATERIALIZED (
  SELECT s.id, IIF(s.is_default_export, 'default', s.name), s.file_path
  FROM wanted
  CROSS JOIN symbols s ON s.id = wanted.id AND s.is_exported = 1
  UNION
  SELECT s.id, r.from_name, r.from_file
  FROM wanted
  CROSS JOIN symbols s ON s.id = wanted.id AND s.is_exported = 1
  CROSS JOIN re_export_chains r ON r.to_file = s.file_path
    AND (r.to_name = s.name OR s.is_default_export AND r.to_name = 'default')
)`;

const USES_SQL = `
${OFFERS_SQL},
loads(resolved_path, file_path) AS MATERIALIZED (
  SELECT o.file_path, d.file_path
  FROM offers o CROSS JOIN dynamic_imports d ON d.resolved_path = o.file_path
  UNION
  SELECT o.file_path, i.file_path
  FROM offers o CROSS JOIN imports i ON i.resolved_path = o.file_path
  WHERE i.kind = 'require' OR EXISTS (
    SELECT 1 FROM import_specifiers n
    WHERE n.import_id = i.id AND n.kind = 'namespace'
  )
)
SELECT symbol_id, file_path, line_start,
       file_path IN (SELECT path FROM test_files) AS in_tests
FROM (
  ${BOUND_USES_SQL}
  UNION ${USES_AFTER_IMPORT_CALL_REQUIRE_OR_STAR_SQL}
  UNION ${USES_BY_PACKAGE_NAME_SQL}
)
ORDER BY file_path, line_start`;

export function readUses(
  db: CodemapDatabase,
  declarations: readonly Declaration[],
  changedPaths: ReadonlySet<string>,
): Map<Declaration, Uses> {
  const { replacedBy } = createClassMembers(db);
  const usedAs = new Map<number, Declaration[]>();
  const uses = new Map<Declaration, Uses>();
  const link = (id: number, declaration: Declaration): void => {
    const known = usedAs.get(id);
    if (known === undefined) usedAs.set(id, [declaration]);
    else known.push(declaration);
  };
  for (const declaration of declarations) {
    const bases = declaration.is_member
      ? declaration.ids.flatMap((id) => replacedBy(declaration.file_path, id))
      : [];
    for (const id of declaration.ids) link(id, declaration);
    for (const { id } of bases) link(id, declaration);
    uses.set(declaration, {
      places: [],
      test_files: [],
      files_outside_change: 0,
      through: [
        ...new Set(bases.map((base) => `${base.parent_name}.${base.name}`)),
      ],
    });
  }

  const rows = db
    .query<UseRecord>(USES_SQL)
    .all(JSON.stringify([...usedAs.keys()]));
  const seen = new Set<string>();
  for (const { symbol_id, file_path, line_start, in_tests } of rows) {
    for (const declaration of usedAs.get(symbol_id) ?? []) {
      if (isInside(declaration, file_path, line_start)) continue;
      const place = `${declaration.ids[0]}\0${file_path}`;
      if (seen.has(place)) continue;
      seen.add(place);
      const { places, test_files } = uses.get(declaration)!;
      if (in_tests === 1) test_files.push(file_path);
      else places.push({ file_path, line_start });
    }
  }
  for (const use of uses.values()) {
    const isOutside = (place: CallPlace): boolean =>
      !changedPaths.has(place.file_path);
    const outside = use.places.filter(isOutside);
    use.files_outside_change = outside.length;
    use.places = [
      ...outside,
      ...use.places.filter((place) => !isOutside(place)),
    ];
  }
  return uses;
}

const isInside = (
  { file_path, ranges }: Declaration,
  path: string,
  line: number,
): boolean =>
  path === file_path &&
  ranges.some(([start, end]) => line >= start && line <= end);

export function findCallsOnUnknownClass(
  db: CodemapDatabase,
  names: Iterable<string>,
): Map<string, CallPlace[]> {
  const rows = db
    .query<CallPlace & { name: string }>(
      `SELECT DISTINCT r.name, c.id, c.file_path, c.line_start
       ${CALLS_ON_UNKNOWN_CLASS_SQL}
       ORDER BY c.file_path, c.line_start`,
    )
    .all(JSON.stringify([...new Set(names)]));
  return Map.groupBy(rows, ({ name }) => name);
}
