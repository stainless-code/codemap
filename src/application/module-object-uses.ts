import type { CodemapDatabase } from "../db";
import { ENTRY_NAME_SQL, OFFERS_SQL } from "./change-exports";
import { NOT_IMPORT_OR_EXPORT_SQL } from "./reference-sql";

export interface Use {
  symbol_id: number;
  file_path: string;
  line_start: number;
}

const LONGEST_PATH = 3;

const IS_PLAIN_SQL = "(t.signature GLOB t.kind || ' *')";

const LOADED_EXPORT_SQL = `CASE WHEN json_extract(t.value_type, '$[0].import') = l.source
           THEN COALESCE(substr(json_extract(t.value_type, '$[1]'), 2), '*') END`;

export const NAMESPACES_SQL = `own_namespaces(file_path, name, module) AS (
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
)`;

const PATHS_SQL = `
${OFFERS_SQL},
${NAMESPACES_SQL},
paths(symbol_id, module, name, path, length) AS (
  SELECT id, file_path, name, name, 1 FROM offers
  UNION
  SELECT p.symbol_id, n.file_path, n.name, n.name || '.' || p.path, p.length + 1
  FROM paths p CROSS JOIN namespaces n ON n.module = p.module
  WHERE p.length < ${LONGEST_PATH}
)
SELECT p.symbol_id, p.module, p.path,
       CASE WHEN s.kind IN ('interface', 'type') THEN 'type'
            WHEN s.kind NOT IN ('class', 'enum', 'namespace') THEN 'value' END AS space
FROM paths p CROSS JOIN symbols s ON s.id = p.symbol_id`;

const LOCALS_SQL = `
WITH modules(file_path) AS (SELECT value FROM json_each(?)),
module_imports(import_id, module, is_resolved) AS (
  SELECT i.id, m.file_path, 1
  FROM modules m CROSS JOIN imports i ON i.resolved_path = m.file_path
  UNION
  SELECT i.id, e.file_path, 0
  FROM modules m
  CROSS JOIN package_entries e ON e.file_path = m.file_path AND e.kind = 'export'
  CROSS JOIN imports i ON i.source = ${ENTRY_NAME_SQL} AND i.resolved_path IS NULL
),
specifiers AS MATERIALIZED (
  SELECT i.module, i.is_resolved, s.kind = 'namespace' AS is_namespace,
         s.imported_name, s.file_path, s.local_name, s.line
  FROM module_imports i CROSS JOIN import_specifiers s ON s.import_id = i.import_id
  WHERE i.is_resolved = 0 OR s.kind = 'namespace'
    OR s.imported_name IN (SELECT value FROM json_each(?))
),
loads(module, file_path, line_start, column_start, scope_local_id, source) AS MATERIALIZED (
  SELECT m.file_path, d.file_path, d.line_start, d.column_start, d.scope_local_id, d.source_text
  FROM modules m CROSS JOIN dynamic_imports d ON d.resolved_path = m.file_path
  UNION
  SELECT m.file_path, i.file_path, i.line_number,
         IIF(COUNT(r.id) = 1, MIN(r.column_start), NULL), MIN(r.scope_local_id), NULL
  FROM modules m
  CROSS JOIN imports i ON i.resolved_path = m.file_path AND i.kind = 'require'
  LEFT JOIN "references" r ON r.file_path = i.file_path
    AND r.line_start = i.line_number AND r.name = 'require'
  GROUP BY i.id
),
load_targets AS MATERIALIZED (
  SELECT l.*, t.id AS symbol_id, t.name AS local_name,
         COALESCE(${LOADED_EXPORT_SQL},
           CASE WHEN w.is_shorthand = 1 THEN t.name WHEN ${IS_PLAIN_SQL} THEN '*' END) AS taken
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
    AND 'member' IS NOT (
      SELECT r.kind FROM "references" r
      WHERE r.file_path = l.file_path
        AND r.line_start BETWEEN l.line_start AND max(l.line_start, t.line_end)
        AND (r.line_start, r.column_start) > (l.line_start, l.column_start)
      ORDER BY r.line_start, r.column_start
      LIMIT 1
    )
  UNION
  SELECT l.*, t.id, t.name, ${LOADED_EXPORT_SQL}
  FROM loads l
  CROSS JOIN symbols p ON p.file_path = l.file_path AND p.kind = 'param'
    AND json_extract(p.value_type, '$[0].import') = l.source
    AND (p.line_start, p.name_column_start) > (l.line_start, l.column_start)
  CROSS JOIN symbols t ON t.file_path = p.file_path AND t.kind = 'param'
    AND t.scope_local_id = p.scope_local_id
  WHERE NOT EXISTS (
    SELECT 1 FROM dynamic_imports d
    WHERE d.file_path = l.file_path
      AND (d.line_start, d.column_start) > (l.line_start, l.column_start)
      AND (d.line_start, d.column_start) < (p.line_start, p.name_column_start)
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
SELECT module, IIF(is_namespace, '*', imported_name) AS taken, is_resolved,
       file_path, local_name, NULL AS local_symbol_id, NULL AS line_start
FROM specifiers
UNION
SELECT module, taken, 1, file_path, local_name, symbol_id, NULL
FROM load_targets
WHERE taken IS NOT NULL
UNION
SELECT module, '*', 1, file_path, NULL, NULL, line_start
FROM open_loads
UNION
SELECT s.module, '*', s.is_resolved, s.file_path, NULL, NULL, s.line
FROM specifiers s CROSS JOIN import_only_files f ON f.path = s.file_path
WHERE s.is_namespace`;

type Space = "type" | "value";

interface Path {
  symbol_id: number;
  module: string;
  path: string;
  space: Space | null;
}

interface Local {
  module: string;
  taken: string;
  is_resolved: number;
  file_path: string;
  local_name: string;
  local_symbol_id: number | null;
  line_start: number | null;
}

const LOCAL_REFERENCES_SQL = `
  SELECT r.id, r.file_path, r.name, r.line_start, IIF(r.kind = 'type', 'type', 'value') AS space,
         b.resolved_symbol_id AS local_symbol_id
  FROM json_each(?) wanted
  CROSS JOIN "references" r ON r.name = json_extract(wanted.value, '$[1]')
    AND r.file_path = json_extract(wanted.value, '$[0]') AND r.kind != 'member' AND r.is_write = 0
  CROSS JOIN bindings b ON b.reference_id = r.id
    AND b.resolved_symbol_id IS json_extract(wanted.value, '$[2]')
    AND (b.resolved_symbol_id IS NOT NULL OR b.resolution_kind IN ('imported', 're-exported'))
  LEFT JOIN symbols t ON t.id = b.resolved_symbol_id
  WHERE (t.name_line, t.name_column_start) IS NOT (r.line_start, r.column_start)
    AND ${NOT_IMPORT_OR_EXPORT_SQL}`;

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

interface Names {
  ends: Path[];
  below: Path[];
  members: Map<string, Names>;
}

interface ModuleObject {
  id: number;
  file_path: string;
  line_start: number;
  space: Space;
  written: string;
  names: Names;
}

interface LocalReference extends Omit<ModuleObject, "written" | "names"> {
  name: string;
  local_symbol_id: number | null;
}

interface MemberReference {
  object_id: number;
  id: number;
  name: string;
  line_start: number;
}

interface ModuleObjectUses {
  uses: Use[];
  unclear: Use[];
}

export function findModuleObjectUses(
  db: CodemapDatabase,
  symbolIds: readonly number[],
): ModuleObjectUses {
  const modules = readModules(db, symbolIds);
  const locals = db
    .query<Local>(LOCALS_SQL)
    .all(
      JSON.stringify([...modules.keys()]),
      JSON.stringify(namesOfObjects(modules)),
    );
  const uses: Use[] = [];
  const unclear: Use[] = [];
  for (const { module, file_path, line_start } of locals) {
    if (line_start === null) continue;
    for (const { symbol_id, space } of modules.get(module)!.below) {
      if (space !== "type") unclear.push({ symbol_id, file_path, line_start });
    }
  }
  let objects = readLocalReferences(db, modules, locals);
  while (objects.length > 0) {
    const members = readMembers(db, objects);
    objects = objects.flatMap((object) => {
      const { file_path, line_start, space, names } = object;
      const add = (to: Use[], paths: readonly Path[]): void => {
        for (const path of paths) {
          if (path.space !== null && path.space !== space) continue;
          to.push({ symbol_id: path.symbol_id, file_path, line_start });
        }
      };
      add(uses, names.ends);
      const member = members.get(object.id);
      if (member === undefined) {
        add(unclear, names.below);
        return [];
      }
      const next = names.members.get(member.name);
      if (next === undefined) return [];
      return {
        id: member.id,
        file_path,
        line_start: member.line_start,
        space,
        written: `${object.written}.${member.name}`,
        names: next,
      };
    });
  }
  return { uses, unclear };
}

const noNames = (): Names => ({ ends: [], below: [], members: new Map() });

function readModules(
  db: CodemapDatabase,
  symbolIds: readonly number[],
): Map<string, Names> {
  const modules = new Map<string, Names>();
  for (const path of db.query<Path>(PATHS_SQL).all(JSON.stringify(symbolIds))) {
    let names = modules.get(path.module) ?? noNames();
    modules.set(path.module, names);
    for (const name of path.path.split(".")) {
      names.below.push(path);
      const next = names.members.get(name) ?? noNames();
      names.members.set(name, next);
      names = next;
    }
    names.ends.push(path);
  }
  return modules;
}

const namesOfObjects = (modules: ReadonlyMap<string, Names>): string[] =>
  [...modules.values()].flatMap(({ members }) =>
    [...members]
      .filter(([, { below }]) => below.length > 0)
      .map(([name]) => name),
  );

function readLocalReferences(
  db: CodemapDatabase,
  modules: ReadonlyMap<string, Names>,
  locals: readonly Local[],
): ModuleObject[] {
  const namesOf = new Map<string, Names[]>();
  for (const local of locals) {
    const { module, taken, is_resolved, file_path, line_start } = local;
    if (line_start !== null) continue;
    const all = modules.get(module)!;
    const names = taken === "*" ? all : all.members.get(taken);
    const isBound = is_resolved === 1 && local.local_symbol_id === null;
    if (names === undefined || (isBound && names.below.length === 0)) continue;
    const key = JSON.stringify([
      file_path,
      local.local_name,
      local.local_symbol_id,
    ]);
    const known = namesOf.get(key);
    if (known === undefined) namesOf.set(key, [names]);
    else known.push(names);
  }
  return db
    .query<LocalReference>(LOCAL_REFERENCES_SQL)
    .all(`[${[...namesOf.keys()].join()}]`)
    .flatMap(({ name, local_symbol_id, ...reference }) =>
      namesOf
        .get(JSON.stringify([reference.file_path, name, local_symbol_id]))!
        .map((names) => ({ ...reference, written: name, names })),
    );
}

function readMembers(
  db: CodemapDatabase,
  objects: readonly ModuleObject[],
): Map<number, MemberReference> {
  const rows = db
    .query<MemberReference>(MEMBERS_SQL)
    .all(
      JSON.stringify(
        objects
          .filter(({ names }) => names.members.size > 0)
          .map(({ id, written }) => [id, written]),
      ),
    );
  return new Map(rows.map((row) => [row.object_id, row]));
}
