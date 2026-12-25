import type { CodemapDatabase } from "../db";
import { ENTRY_NAME_SQL, OFFERS_SQL } from "./change-exports";

export interface Use {
  symbol_id: number;
  file_path: string;
  line_start: number;
}

const LONGEST_PATH = 3;

const IS_PLAIN_SQL = "(t.signature GLOB t.kind || ' *')";

const TAKEN_NAMES_SQL = `
${OFFERS_SQL},
own_namespaces(file_path, name, module) AS (
  SELECT file_path, name, re_export_resolved_path
  FROM exports
  WHERE is_re_export = 1 AND re_export_imported_name IS NULL AND name != '*'
  UNION
  SELECT e.file_path, e.name, i.resolved_path
  FROM import_specifiers s
  CROSS JOIN imports i ON i.id = s.import_id AND i.resolved_path IS NOT NULL
  CROSS JOIN exports e ON e.file_path = s.file_path AND e.is_re_export = 0
    AND COALESCE(e.re_export_imported_name, e.name) = s.local_name
  WHERE s.kind = 'namespace'
),
namespaces(file_path, name, module) AS MATERIALIZED (
  SELECT * FROM own_namespaces
  UNION
  SELECT r.from_file, r.from_name, n.module
  FROM own_namespaces n
  CROSS JOIN re_export_chains r ON r.to_file = n.file_path AND r.to_name = n.name
),
paths(id, space, module, path, name, rest, length) AS (
  SELECT o.id,
         CASE WHEN s.kind IN ('interface', 'type') THEN 'type'
              WHEN s.kind NOT IN ('class', 'enum', 'namespace') THEN 'value' END,
         o.file_path, o.name, o.name, '', 1
  FROM offers o CROSS JOIN symbols s ON s.id = o.id
  UNION
  SELECT p.id, p.space, n.file_path, n.name || '.' || p.path, n.name, p.path, p.length + 1
  FROM paths p CROSS JOIN namespaces n ON n.module = p.module
  WHERE p.length < ${LONGEST_PATH}
),
modules(file_path) AS MATERIALIZED (SELECT DISTINCT module FROM paths),
module_imports(import_id, module, is_resolved) AS (
  SELECT i.id, m.file_path, 1
  FROM modules m CROSS JOIN imports i ON i.resolved_path = m.file_path
  UNION
  SELECT i.id, e.file_path, 0
  FROM modules m
  CROSS JOIN package_entries e ON e.file_path = m.file_path AND e.kind = 'export'
  CROSS JOIN imports i ON i.source = ${ENTRY_NAME_SQL} AND i.resolved_path IS NULL
),
loads(module, file_path, line_start, column_start, scope_local_id) AS MATERIALIZED (
  SELECT m.file_path, d.file_path, d.line_start, d.column_start, d.scope_local_id
  FROM modules m CROSS JOIN dynamic_imports d ON d.resolved_path = m.file_path
  UNION
  SELECT m.file_path, i.file_path, i.line_number,
         IIF(COUNT(r.id) = 1, MIN(r.column_start), NULL), MIN(r.scope_local_id)
  FROM modules m
  CROSS JOIN imports i ON i.resolved_path = m.file_path AND i.kind = 'require'
  LEFT JOIN "references" r ON r.file_path = i.file_path
    AND r.line_start = i.line_number AND r.name = 'require'
  GROUP BY i.id
),
load_targets AS MATERIALIZED (
  SELECT l.*, t.id AS symbol_id, t.name AS local_name,
         CASE WHEN w.is_shorthand = 1 THEN t.name WHEN ${IS_PLAIN_SQL} THEN '*' END AS taken
  FROM loads l
  CROSS JOIN "references" w ON w.file_path = l.file_path AND w.is_write = 1
    AND w.scope_local_id = l.scope_local_id
    AND (w.line_start, w.column_start) < (l.line_start, l.column_start)
  CROSS JOIN bindings b ON b.reference_id = w.id
  CROSS JOIN symbols t ON t.id = b.resolved_symbol_id AND t.kind IN ('const', 'let', 'var')
  WHERE (NOT ${IS_PLAIN_SQL} OR l.line_start <= t.line_end)
    AND NOT EXISTS (
      SELECT 1 FROM "references" r
      LEFT JOIN bindings rb ON rb.reference_id = r.id
      LEFT JOIN symbols t ON t.id = rb.resolved_symbol_id
      WHERE r.file_path = l.file_path
        AND r.line_start BETWEEN w.line_start AND l.line_start
        AND (r.line_start, r.column_start) > (w.line_start, w.column_start)
        AND (r.line_start, r.column_start) < (l.line_start, l.column_start)
        AND (r.is_write = 0 OR ${IS_PLAIN_SQL})
    )
    AND NOT EXISTS (
      SELECT 1 FROM dynamic_imports d
      WHERE d.file_path = l.file_path
        AND (d.line_start, d.column_start) > (w.line_start, w.column_start)
        AND (d.line_start, d.column_start) < (l.line_start, l.column_start)
    )
    AND NOT EXISTS (
      SELECT 1 FROM "references" r
      WHERE r.file_path = l.file_path AND r.kind = 'member'
        AND r.line_start BETWEEN l.line_start AND max(l.line_start, t.line_end)
        AND (r.line_start, r.column_start) > (l.line_start, l.column_start)
    )
),
open_loads AS (
  SELECT l.module, l.file_path, l.line_start
  FROM loads l
  LEFT JOIN load_targets t ON t.file_path = l.file_path
    AND t.line_start = l.line_start AND t.column_start = l.column_start
  GROUP BY l.module, l.file_path, l.line_start, l.column_start
  HAVING COUNT(t.taken) = 0 OR COUNT(t.taken) < COUNT(t.symbol_id)
)
SELECT p.id AS symbol_id, p.space, s.file_path, s.local_name, NULL AS local_symbol_id,
       IIF(s.kind = 'namespace', p.path, p.rest) AS path, NULL AS line_start
FROM paths p
CROSS JOIN module_imports i ON i.module = p.module
CROSS JOIN import_specifiers s ON s.import_id = i.import_id
WHERE s.kind = 'namespace'
  OR s.imported_name = p.name AND (p.rest != '' OR i.is_resolved = 0)
UNION
SELECT p.id, p.space, t.file_path, t.local_name, t.symbol_id, IIF(t.taken = '*', p.path, p.rest), NULL
FROM paths p
CROSS JOIN load_targets t ON t.module = p.module AND t.taken IN ('*', p.name)
UNION
SELECT p.id, p.space, l.file_path, NULL, NULL, '', l.line_start
FROM paths p CROSS JOIN open_loads l ON l.module = p.module`;

type Space = "type" | "value";

interface TakenName {
  symbol_id: number;
  space: Space | null;
  file_path: string;
  local_name: string | null;
  local_symbol_id: number | null;
  path: string;
  line_start: number | null;
}

export const NOT_IMPORT_OR_EXPORT_SQL = `NOT EXISTS (
      SELECT 1 FROM import_specifiers i
      WHERE i.file_path = r.file_path
        AND (i.line = r.line_start AND i.column_start = r.column_start
          OR i.imported_line = r.line_start AND i.imported_column = r.column_start)
    )
    AND NOT EXISTS (
      SELECT 1 FROM exports e
      WHERE e.file_path = r.file_path
        AND (e.local_line = r.line_start AND e.local_column = r.column_start
          OR e.line_start = r.line_start AND e.column_start = r.column_start)
    )`;

const LOCAL_REFERENCES_SQL = `
  SELECT r.id, r.file_path, r.name, r.line_start, IIF(r.kind = 'type', 'type', 'value') AS space,
         b.resolved_symbol_id AS local_symbol_id
  FROM json_each(?) wanted
  CROSS JOIN "references" r ON r.name = json_extract(wanted.value, '$[1]')
    AND r.file_path = json_extract(wanted.value, '$[0]') AND r.kind != 'member' AND r.is_write = 0
  CROSS JOIN bindings b ON b.reference_id = r.id
    AND b.resolved_symbol_id IS json_extract(wanted.value, '$[2]')
    AND (b.resolved_symbol_id IS NOT NULL OR b.resolution_kind IN ('imported', 're-exported'))
  WHERE ${NOT_IMPORT_OR_EXPORT_SQL}`;

const MEMBERS_SQL = `
  SELECT r.id AS object_id, m.id, m.name, m.line_start
  FROM json_each(?) object
  CROSS JOIN "references" r ON r.id = json_extract(object.value, '$[0]')
  CROSS JOIN "references" m ON m.id = (
    SELECT n.id FROM "references" n
    WHERE n.file_path = r.file_path
      AND n.line_start >= r.line_start
      AND (n.line_start, n.column_start) > (r.line_start, r.column_start)
    ORDER BY n.line_start, n.column_start
    LIMIT 1
  ) AND m.kind = 'member'
  WHERE m.line_start = r.line_start
      AND m.column_start = r.column_end + 1 + m.is_optional_member
    OR EXISTS (
      SELECT 1 FROM calls c
      WHERE c.file_path = m.file_path AND c.line_start = m.line_start
        AND c.column_start = m.column_start
        AND c.callee_name = json_extract(object.value, '$[1]') || '.' || m.name
    )`;

interface Target {
  symbol_id: number;
  path: string[];
}

interface ModuleObject {
  id: number;
  file_path: string;
  line_start: number;
  written: string;
  targets: Target[];
}

interface LocalReference {
  id: number;
  file_path: string;
  name: string;
  line_start: number;
  space: Space;
  local_symbol_id: number | null;
}

interface MemberReference {
  object_id: number;
  id: number;
  name: string;
  line_start: number;
}

export interface ModuleObjectUses {
  uses: Use[];
  unclear: Use[];
}

export function findModuleObjectUses(
  db: CodemapDatabase,
  symbolIds: readonly number[],
): ModuleObjectUses {
  const taken = db
    .query<TakenName>(TAKEN_NAMES_SQL)
    .all(JSON.stringify(symbolIds));
  const uses: Use[] = [];
  const unclear = taken.flatMap(({ symbol_id, file_path, line_start }) =>
    line_start === null ? [] : { symbol_id, file_path, line_start },
  );
  let objects = readLocalReferences(
    db,
    taken.filter(({ line_start }) => line_start === null),
  );
  while (objects.length > 0) {
    const members = readMembers(db, objects);
    objects = objects.flatMap((object) => {
      const { file_path, line_start, targets } = object;
      const member = members.get(object.id);
      const left: Target[] = [];
      for (const { symbol_id, path } of targets) {
        const use = { symbol_id, file_path, line_start };
        if (path.length === 0) uses.push(use);
        else if (member === undefined) unclear.push(use);
        else if (path[0] === member.name) {
          left.push({ symbol_id, path: path.slice(1) });
        }
      }
      if (member === undefined || left.length === 0) return [];
      return {
        id: member.id,
        file_path,
        line_start: member.line_start,
        written: `${object.written}.${member.name}`,
        targets: left,
      };
    });
  }
  return { uses, unclear };
}

function readLocalReferences(
  db: CodemapDatabase,
  taken: readonly TakenName[],
): ModuleObject[] {
  const targetsOf = Map.groupBy(taken, (name) =>
    JSON.stringify([name.file_path, name.local_name, name.local_symbol_id]),
  );
  return db
    .query<LocalReference>(LOCAL_REFERENCES_SQL)
    .all(`[${[...targetsOf.keys()].join()}]`)
    .map(({ id, file_path, name, line_start, space, local_symbol_id }) => ({
      id,
      file_path,
      line_start,
      written: name,
      targets: targetsOf
        .get(JSON.stringify([file_path, name, local_symbol_id]))!
        .filter((target) => target.space === null || target.space === space)
        .map(({ symbol_id, path }) => ({
          symbol_id,
          path: path.split(".").filter(Boolean),
        })),
    }));
}

function readMembers(
  db: CodemapDatabase,
  objects: readonly ModuleObject[],
): Map<number, MemberReference> {
  const rows = db
    .query<MemberReference>(MEMBERS_SQL)
    .all(JSON.stringify(objects.map(({ id, written }) => [id, written])));
  return new Map(rows.map((row) => [row.object_id, row]));
}
