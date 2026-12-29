import { posix } from "node:path";

import { changeTempTables, MODULE_OBJECT_USES_DDL } from "../db";
import type { CodemapDatabase } from "../db";
import {
  RETURNED_TO_MOCK,
  TEST_LOADERS,
  TEST_OBJECTS,
} from "../extractors/test-loaders";
import { ENTRY_NAME_SQL, OFFERS_SQL } from "./change-exports";
import { createAroundLookup, stemOf } from "./file-mentions";
import { NOT_CLOSING_TAG_SQL, NOT_IMPORT_OR_EXPORT_SQL } from "./reference-sql";
import { readsTable } from "./sql-sources";

interface Place {
  file_path: string;
  line_start: number;
}

interface NamedPlace extends Place {
  id?: number;
  is_closing_tag?: number;
  column_start: number;
  name: string;
  written: string;
}

export interface Use extends Place {
  symbol_id: number;
}

export type NamedUse = Use & NamedPlace;

const ANY_EXPORT = "*";

const LONGEST_PATH = 3;

const IS_PLAIN_SQL = "(t.signature GLOB t.kind || ' *')";

const TEST_LOAD_NAMES = [...TEST_OBJECTS, ...TEST_LOADERS]
  .map((name) => `'${name}'`)
  .join();

const takenByStepSql = (step: number): string =>
  `CASE WHEN json_type(t.value_type, '$[${step}]') IS NULL THEN '*'
                WHEN json_extract(t.value_type, '$[${step}]') GLOB '.*'
                THEN substr(json_extract(t.value_type, '$[${step}]'), 2) END`;

const TAKEN_BY_LOAD_SQL = `CASE
           WHEN json_extract(t.value_type, '$[0].import') = l.source THEN ${takenByStepSql(1)}
           WHEN l.source IS NULL AND json_extract(t.value_type, '$[0]') = 'require'
           THEN ${takenByStepSql(2)}
         END`;

/** External: `vi.mock(import("./x"))` takes only the path. https://vitest.dev/api/vi.html#vi-mock */
const IS_MOCK_SQL = `EXISTS (
    SELECT 1 FROM calls c
    WHERE c.file_path = d.file_path AND c.callee_name IN ('vi.mock', 'vi.doMock')
      AND c.line_start = d.line_start
      AND c.column_end + length('(import(') = d.column_start
  )`;

export const NAMESPACES_SQL = `own_namespaces(file_path, name, local_name, module) AS (
  SELECT file_path, name, name, re_export_resolved_path
  FROM exports
  WHERE is_re_export = 1 AND re_export_imported_name IS NULL AND name != '*'
  UNION
  SELECT e.file_path, e.name, s.local_name, i.resolved_path
  FROM import_specifiers s
  CROSS JOIN imports i ON i.id = s.import_id AND i.resolved_path IS NOT NULL
  CROSS JOIN exports e ON e.file_path = s.file_path AND e.is_re_export = 0
    AND COALESCE(e.re_export_imported_name, e.name) = s.local_name
  WHERE s.kind = 'namespace'
),
namespaces(file_path, name, module) AS MATERIALIZED (
  SELECT file_path, name, module FROM own_namespaces
  UNION
  SELECT r.from_file, r.from_name, n.module
  FROM own_namespaces n
  CROSS JOIN re_export_chains r ON r.to_file = n.file_path
    AND r.to_name IN (n.name, n.local_name)
  UNION
  SELECT from_file, from_name, to_file
  FROM re_export_chains
  WHERE to_name = '*' AND from_name != '*'
)`;

const IS_NAMESPACE_CHAIN_SQL = "r.to_name = '*' AND r.from_name != '*'";

const EXPORTS_OF_SPECIFIER_SQL = `CROSS JOIN exports e ON e.file_path = s.file_path
    AND e.is_re_export = 0 AND COALESCE(e.re_export_imported_name, e.name) = s.local_name`;

const EXPORTED_AS_NAMESPACE_SQL = `CROSS JOIN whole_imports s ON s.module = n.file_path
  ${EXPORTS_OF_SPECIFIER_SQL}`;

const isAnyImportedWholeSql = (files: string): string => `EXISTS (
    SELECT 1 FROM ${files} f
    CROSS JOIN imports i ON i.resolved_path = f.file_path
    CROSS JOIN import_specifiers s ON s.import_id = i.id AND s.kind = 'namespace')`;

const PATHS_SQL = `
${OFFERS_SQL},
whole_imports(module, file_path, local_name) AS MATERIALIZED (
  SELECT i.resolved_path, s.file_path, s.local_name
  FROM import_specifiers s
  CROSS JOIN imports i ON i.id = s.import_id AND i.resolved_path IS NOT NULL
  WHERE s.kind = 'namespace' AND (${isAnyImportedWholeSql("offers")} OR EXISTS (
    SELECT 1 FROM offers f
    CROSS JOIN re_export_chains r ON r.to_file = f.file_path AND ${IS_NAMESPACE_CHAIN_SQL}))
),
namespaces(file_path, name, module, length) AS (
  SELECT DISTINCT file_path, NULL, NULL, 1 FROM offers
  UNION
  SELECT e.file_path, e.name, n.file_path, n.length + 1
  FROM namespaces n
  ${EXPORTED_AS_NAMESPACE_SQL}
  WHERE n.length < ${LONGEST_PATH}
  UNION
  SELECT r.from_file, r.from_name, n.file_path, n.length + 1
  FROM namespaces n
  ${EXPORTED_AS_NAMESPACE_SQL}
  CROSS JOIN re_export_chains r ON r.to_file = e.file_path
    AND r.to_name IN (e.name, s.local_name)
  WHERE n.length < ${LONGEST_PATH}
  UNION
  SELECT r.from_file, r.from_name, n.file_path, n.length + 1
  FROM namespaces n
  CROSS JOIN re_export_chains r ON r.to_file = n.file_path AND ${IS_NAMESPACE_CHAIN_SQL}
  WHERE n.length < ${LONGEST_PATH}
),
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

const LOADS_DEFAULT_SQL = `EXISTS (
    SELECT 1 FROM import_specifiers p
    WHERE p.file_path = l.file_path AND l.returned_to = p.local_name
        || IIF(p.source = 'react' AND p.imported_name IS NOT 'lazy', '.lazy', '')
      AND p.source IN ('react', 'next/dynamic', '@loadable/component')
      AND (p.source = 'react' OR p.imported_name = 'default')
  )`;

const localsSql = (loadsRead: string): string => `
WITH modules(file_path) AS (SELECT value FROM json_each(?)),
namespaces(file_path, name) AS (
  SELECT m.file_path, e.name
  FROM modules m
  CROSS JOIN import_specifiers s ON s.kind = 'namespace' AND s.file_path = m.file_path
  ${EXPORTS_OF_SPECIFIER_SQL}
  UNION
  SELECT r.from_file, r.from_name
  FROM (
    SELECT DISTINCT r.from_file, r.to_file
    FROM modules m CROSS JOIN re_export_chains r ON r.from_file = m.file_path
  ) behind
  CROSS JOIN import_specifiers s ON s.kind = 'namespace' AND s.file_path = behind.to_file
  ${EXPORTS_OF_SPECIFIER_SQL}
  CROSS JOIN re_export_chains r ON r.to_file = behind.to_file
    AND r.to_name IN (e.name, s.local_name) AND r.from_file = behind.from_file
  UNION
  SELECT r.from_file, r.from_name
  FROM modules m
  CROSS JOIN re_export_chains r ON r.from_file = m.file_path AND ${IS_NAMESPACE_CHAIN_SQL}
),
not_leading_there(file_path, import_id) AS MATERIALIZED (
  SELECT e.file_path, i.id
  FROM package_entries e
  CROSS JOIN imports i ON i.source = ${ENTRY_NAME_SQL}
  WHERE e.kind = 'export' AND e.file_path IN (SELECT file_path FROM modules)
    AND NOT EXISTS (
      SELECT 1 FROM imports there
      WHERE there.resolved_path = e.file_path AND there.file_path = i.file_path)
),
imported(module, taken, file_path, line_start, local_name) AS MATERIALIZED (
  SELECT i.resolved_path, '*', s.file_path, s.line, s.local_name
  FROM import_specifiers s
  CROSS JOIN imports i ON i.id = s.import_id
  WHERE s.kind = 'namespace' AND ${isAnyImportedWholeSql("modules")}
    AND i.resolved_path IN (SELECT file_path FROM modules)
  UNION
  SELECT i.resolved_path, s.imported_name, s.file_path, s.line, s.local_name
  FROM namespaces n
  CROSS JOIN import_specifiers s ON s.imported_name = n.name AND s.kind != 'namespace'
  CROSS JOIN imports i ON i.id = s.import_id AND i.resolved_path = n.file_path
  WHERE n.name != 'default'
  UNION
  SELECT i.resolved_path, s.imported_name, s.file_path, s.line, s.local_name
  FROM namespaces n
  CROSS JOIN imports i ON i.resolved_path = n.file_path
  CROSS JOIN import_specifiers s ON s.import_id = i.id AND s.imported_name = n.name
  WHERE n.name = 'default'
  UNION
  SELECT e.file_path, IIF(s.kind = 'namespace', '*', s.imported_name),
         s.file_path, s.line, s.local_name
  FROM not_leading_there e
  CROSS JOIN imports i ON i.id = e.import_id AND i.resolved_path IS NULL
  CROSS JOIN import_specifiers s ON s.import_id = i.id
),
loads(module, file_path, line_start, column_start, scope_local_id, source, returned_to) AS MATERIALIZED (
  SELECT m.file_path, d.file_path, d.line_start, d.column_start, d.scope_local_id, d.source_text,
         d.returned_to
  FROM modules m CROSS JOIN dynamic_imports d ON d.resolved_path = m.file_path
  WHERE d.source_kind != 'type' AND NOT ${IS_MOCK_SQL} AND ${loadsRead}
  UNION
  SELECT m.file_path, i.file_path, i.line_number,
         IIF(COUNT(r.id) = 1, MIN(r.column_start), NULL), MIN(r.scope_local_id), NULL, NULL
  FROM modules m
  CROSS JOIN imports i ON i.resolved_path = m.file_path AND i.kind = 'require'
  LEFT JOIN "references" r ON r.file_path = i.file_path
    AND r.line_start = i.line_number AND r.name = 'require'
  GROUP BY i.id
),
load_targets AS MATERIALIZED (
  SELECT l.*, t.id AS symbol_id, t.name AS local_name,
         NULLIF(
           ${TAKEN_BY_LOAD_SQL},
           IIF(t.is_exported = 1, '*', NULL)
         ) AS taken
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
        AND r.kind != 'type' AND r.name NOT IN (${TEST_LOAD_NAMES})
        AND r.taken_members IS NOT '[]'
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
  SELECT l.*, t.id, t.name, ${TAKEN_BY_LOAD_SQL}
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
  SELECT l.*
  FROM loads l
  LEFT JOIN load_targets t ON t.file_path = l.file_path
    AND t.line_start = l.line_start AND t.column_start = l.column_start
  GROUP BY l.module, l.file_path, l.line_start, l.column_start
  HAVING COUNT(t.taken) = 0 OR COUNT(t.taken) < COUNT(t.symbol_id)
)
SELECT module, taken, file_path, line_start, local_name, NULL AS local_symbol_id,
       NULL AS default_source, NULL AS column_start
FROM imported
UNION
SELECT module, taken, file_path, line_start, local_name, symbol_id, NULL, NULL
FROM load_targets
WHERE taken IS NOT NULL
UNION
SELECT module, IIF(is_default, 'default', '*'), file_path, line_start, NULL, NULL,
       IIF(is_default, source, NULL), column_start + 1
FROM (SELECT l.*, ${LOADS_DEFAULT_SQL} AS is_default FROM open_loads l)
UNION
SELECT m.file_path, d.type_taken, d.file_path, d.line_start, NULL, NULL,
       d.source_text, d.column_start
FROM modules m CROSS JOIN dynamic_imports d ON d.resolved_path = m.file_path
WHERE d.source_kind = 'type'
UNION
SELECT i.module, i.taken, i.file_path, i.line_start, NULL, NULL, NULL, NULL
FROM imported i CROSS JOIN import_only_files f ON f.path = i.file_path`;

const ALL_LOCALS_SQL = localsSql("1");
const LOCALS_OUTSIDE_MOCKS_SQL = localsSql(
  `d.returned_to IS NOT '${RETURNED_TO_MOCK}'`,
);

type Space = "type" | "value";

interface Path {
  symbol_id: number;
  module: string;
  path: string;
  space: Space | null;
}

interface ModuleExport {
  module: string;
  name: string;
  space: null;
}

interface Local {
  module: string;
  taken: string;
  file_path: string;
  line_start: number;
  local_name: string | null;
  local_symbol_id: number | null;
  default_source: string | null;
  column_start: number;
}

const LOCAL_REFERENCES_SQL = `
  SELECT r.id, r.file_path, r.name, r.line_start, r.column_start,
         IIF(r.kind = 'type', 'type', 'value') AS space,
         NOT ${NOT_CLOSING_TAG_SQL} AS is_closing_tag,
         json_extract(wanted.value, '$[2]') AS local_symbol_id, r.taken_members
  FROM json_each(?) wanted
  CROSS JOIN "references" r ON r.name = json_extract(wanted.value, '$[1]')
    AND r.file_path = json_extract(wanted.value, '$[0]') AND r.kind != 'member' AND r.is_write = 0
  CROSS JOIN bindings b ON b.reference_id = r.id
    AND CASE WHEN json_extract(wanted.value, '$[2]') IS NULL
      THEN b.resolution_kind IN ('imported', 're-exported')
      ELSE b.resolved_symbol_id = json_extract(wanted.value, '$[2]') END
  LEFT JOIN symbols t ON t.id = b.resolved_symbol_id
  WHERE (t.name_line, t.name_column_start) IS NOT (r.line_start, r.column_start)
    AND ${NOT_IMPORT_OR_EXPORT_SQL}`;

const MEMBERS_SQL = `
  SELECT r.id AS object_id, m.id, m.name, m.line_start, m.column_start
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

interface Names<Item> {
  ends: readonly Item[];
  below: readonly Item[];
  member: (name: string) => Names<Item> | undefined;
}

interface ModuleObject<Item> extends NamedPlace {
  id: number;
  space: Space;
  taken_members: string | null;
  written: string;
  names: Names<Item>;
}

interface LocalReference extends Omit<
  ModuleObject<never>,
  "written" | "names"
> {
  local_symbol_id: number | null;
}

interface MemberReference {
  object_id: number;
  id: number;
  name: string;
  line_start: number;
  column_start: number;
}

interface FoundItem<Item> extends Place {
  item: Item;
}

type FoundUse<Item> = FoundItem<Item> & NamedPlace;

interface FoundUses<Item> {
  loaded: FoundItem<Item>[];
  uses: FoundUse<Item>[];
  unclear: FoundItem<Item>[];
}

interface ModuleObjectUses {
  uses: NamedUse[];
  unclear: Use[];
}

export type ModuleObjectSearch = (
  symbolIds: readonly number[],
) => ModuleObjectUses;

export function createModuleObjectSearch(
  db: CodemapDatabase,
): ModuleObjectSearch {
  const searched = new Set<number>();
  const known: ModuleObjectUses = { uses: [], unclear: [] };
  return (symbolIds) => {
    const wanted = new Set(symbolIds);
    const missing = [...wanted].filter((id) => !searched.has(id));
    if (missing.length > 0) {
      const { uses, unclear } = findModuleObjectUses(db, missing);
      for (const id of missing) searched.add(id);
      known.uses.push(...uses);
      known.unclear.push(...unclear);
    }
    const isWanted = ({ symbol_id }: Use) => wanted.has(symbol_id);
    return {
      uses: known.uses.filter(isWanted),
      unclear: known.unclear.filter(isWanted),
    };
  };
}

export function findModuleObjectUses(
  db: CodemapDatabase,
  symbolIds: readonly number[],
): ModuleObjectUses {
  const modules = readWantedNames(db, symbolIds);
  const loads = findLoadsByPattern(db, [...modules.keys()]);
  const { uses, unclear } = findUses(db, ALL_LOCALS_SQL, modules, loads);
  const toUse = <Found extends FoundItem<Path>>({ item, ...place }: Found) => ({
    symbol_id: item.symbol_id,
    ...place,
  });
  return { uses: uses.map(toUse), unclear: unclear.map(toUse) };
}

function findUses<Item extends { space: Space | null }>(
  db: CodemapDatabase,
  sql: string,
  modules: ReadonlyMap<string, Names<Item>>,
  loadsByPattern: readonly LoadedModule[],
): FoundUses<Item> {
  const wanted = JSON.stringify([...modules.keys()]);
  const locals = db.query<Local>(sql).all(wanted);
  const loaded: FoundItem<Item>[] = [];
  const uses: FoundUse<Item>[] = [];
  const unclear: FoundItem<Item>[] = [];
  for (const { module, taken, file_path, line_start, ...local } of locals) {
    const names = namesTaken(modules, module, taken);
    if (local.local_symbol_id !== null) {
      for (const item of names?.ends ?? []) {
        loaded.push({ item, file_path, line_start });
      }
    }
    if (local.local_name !== null) continue;
    const { default_source: name, column_start } = local;
    if (name !== null) {
      for (const item of endsAlong(modules.get(module)!, taken.split("."))) {
        uses.push({
          item,
          file_path,
          line_start,
          column_start,
          name,
          written: name,
        });
      }
    }
    for (const item of names?.below ?? []) {
      if (item.space !== "type") unclear.push({ item, file_path, line_start });
    }
  }
  for (const { module, ...place } of loadsByPattern) {
    for (const item of modules.get(module)!.below) {
      if (item.space !== "type") unclear.push({ item, ...place });
    }
  }
  let objects = readLocalReferences(db, modules, locals);
  while (objects.length > 0) {
    const members = readMembers(
      db,
      objects.filter(({ names }) => names.below.length > 0),
    );
    objects = objects.flatMap((object) => {
      const { id, is_closing_tag, space, names } = object;
      const { file_path, line_start, column_start, name } = object;
      const place = { file_path, line_start, column_start, name };
      const at = <At extends Place>(items: readonly Item[], named: At) =>
        items
          .filter((item) => item.space === null || item.space === space)
          .map((item) => ({ item, ...named }));
      uses.push(
        ...at(names.ends, {
          ...place,
          id,
          is_closing_tag,
          written: object.written,
        }),
      );
      const member = members.get(object.id);
      if (member === undefined && object.taken_members !== null) {
        for (const name of JSON.parse(object.taken_members) as string[]) {
          const taken = names.member(name);
          uses.push(...at(taken?.ends ?? [], { ...place, written: name }));
          unclear.push(...at(taken?.below ?? [], place));
        }
        return [];
      }
      if (member === undefined) {
        unclear.push(...at(names.below, place));
        return [];
      }
      const next = names.member(member.name);
      if (next === undefined) return [];
      return {
        id: member.id,
        file_path,
        line_start: member.line_start,
        column_start: member.column_start,
        name: member.name,
        is_closing_tag,
        space,
        taken_members: null,
        written: `${object.written}.${member.name}`,
        names: next,
      };
    });
  }
  return { loaded, uses, unclear };
}

interface LoadedModule extends Place {
  module: string;
}

const PATTERNS_SQL = `
  WITH loads AS (
    SELECT file_path, line_start, source_kind = 'template' AS is_template,
           trim(source_text, '\`') AS text
    FROM dynamic_imports
    WHERE source_kind IN ('template', 'expression')
  )
  SELECT l.file_path, l.line_start,
         COALESCE(s.value || IIF(l.is_template, substr(l.text, instr(l.text, '}') + 1), ''), l.text) AS pattern
  FROM loads l
  LEFT JOIN symbols s ON s.file_path = l.file_path AND s.kind = 'const'
    AND s.name = CASE
      WHEN NOT l.is_template THEN l.text
      WHEN l.text GLOB '\${*' THEN substr(l.text, 3, instr(l.text, '}') - 3)
    END
  WHERE pattern GLOB '.*'`;

function findLoadsByPattern(
  db: CodemapDatabase,
  paths: readonly string[],
): LoadedModule[] {
  const patterns = db.query<Place & { pattern: string }>(PATTERNS_SQL).all();
  if (patterns.length === 0) return [];
  const filesAround = createAroundLookup(new Set(paths));
  const filesOfStem = Map.groupBy(paths, stemOf);
  return patterns.flatMap(({ pattern, ...place }) => {
    const [start, end] = pattern.split(/\$\{.*\}/s);
    const folder = posix.dirname(place.file_path);
    const path = posix.join(folder, start!);
    const found =
      end === undefined
        ? [path, `${path}/index`].flatMap(
            (each) => filesOfStem.get(stemOf(each)) ?? [],
          )
        : filesAround(path, stemOf(end));
    return found.map((module) => ({ module, ...place }));
  });
}

const namesTaken = <Item>(
  modules: ReadonlyMap<string, Names<Item>>,
  module: string,
  taken: string,
): Names<Item> | undefined => {
  const all = modules.get(module)!;
  return taken === ANY_EXPORT
    ? all
    : taken
        .split(".")
        .reduce<Names<Item> | undefined>(
          (names, name) => names?.member(name),
          all,
        );
};

function endsAlong<Item>(
  names: Names<Item>,
  [name, ...others]: readonly string[],
): Item[] {
  const next =
    name === undefined || name === ANY_EXPORT ? undefined : names.member(name);
  return next === undefined ? [] : [...next.ends, ...endsAlong(next, others)];
}

function readWantedNames(
  db: CodemapDatabase,
  symbolIds: readonly number[],
): Map<string, Names<Path>> {
  interface WantedNames extends Names<Path> {
    ends: Path[];
    below: Path[];
    members: Map<string, WantedNames>;
  }
  const noNames = (): WantedNames => {
    const members = new Map<string, WantedNames>();
    return {
      ends: [],
      below: [],
      members,
      member: (name) => members.get(name),
    };
  };
  const modules = new Map<string, WantedNames>();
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

function readLocalReferences<Item>(
  db: CodemapDatabase,
  modules: ReadonlyMap<string, Names<Item>>,
  locals: readonly Local[],
): ModuleObject<Item>[] {
  const namesOf = new Map<string, Names<Item>[]>();
  for (const local of locals) {
    const { module, taken, file_path, local_name } = local;
    if (local_name === null) continue;
    const names = namesTaken(modules, module, taken);
    if (names === undefined) continue;
    const key = JSON.stringify([file_path, local_name, local.local_symbol_id]);
    const known = namesOf.get(key);
    if (known === undefined) namesOf.set(key, [names]);
    else known.push(names);
  }
  return db
    .query<LocalReference>(LOCAL_REFERENCES_SQL)
    .all(`[${[...namesOf.keys()].join()}]`)
    .flatMap(({ local_symbol_id, ...reference }) => {
      const { file_path, name } = reference;
      return namesOf
        .get(JSON.stringify([file_path, name, local_symbol_id]))!
        .map((names) => ({ ...reference, written: name, names }));
    });
}

export function readMembers(
  db: CodemapDatabase,
  objects: readonly { id: number; written: string }[],
): Map<number, MemberReference> {
  const rows = db
    .query<MemberReference>(MEMBERS_SQL)
    .all(JSON.stringify(objects.map(({ id, written }) => [id, written])));
  return new Map(rows.map((row) => [row.object_id, row]));
}

const TABLE = "module_object_uses";

const MODULES_SQL = `
WITH ${NAMESPACES_SQL}
SELECT m.module, m.file_path, m.name
FROM (
  SELECT module, file_path, name FROM namespaces
  UNION
  SELECT file_path, NULL, NULL FROM namespaces
  UNION
  SELECT i.resolved_path, NULL, NULL
  FROM import_specifiers s CROSS JOIN imports i ON i.id = s.import_id
  WHERE s.kind = 'namespace'
  UNION
  SELECT resolved_path, NULL, NULL FROM imports WHERE kind = 'require'
  UNION
  SELECT resolved_path, NULL, NULL FROM dynamic_imports
) m
WHERE m.module IN (SELECT path FROM files)`;

export const readsModuleObjectUses = (sql: string): boolean =>
  readsTable(sql, TABLE);

export function ensureModuleObjectUses(db: CodemapDatabase, sql: string): void {
  if (!readsModuleObjectUses(sql)) return;
  const filled = db.query("SELECT 1 FROM temp.sqlite_schema WHERE name = ?");
  if (filled.get(TABLE) != null) return;
  changeTempTables(db, () => fillModuleObjectUses(db));
}

function fillModuleObjectUses(db: CodemapDatabase): void {
  const paths = db.query<{ path: string }>("SELECT path FROM files").all();
  const loads = findLoadsByPattern(
    db,
    paths.map(({ path }) => path),
  );
  const { loaded, uses, unclear } = findUses(
    db,
    LOCALS_OUTSIDE_MOCKS_SQL,
    readAllNames(
      db,
      loads.map(({ module }) => module),
    ),
    loads,
  );
  db.run(MODULE_OBJECT_USES_DDL);
  db.run(
    `INSERT INTO temp.${TABLE}
     SELECT value ->> 0, value ->> 1, value ->> 2, MIN(value ->> 3)
     FROM json_each(?) GROUP BY 1, 2, 3`,
    [
      JSON.stringify(
        [...loaded, ...uses, ...unclear].map(
          ({ item, file_path, line_start }) => [
            item.module,
            item.name,
            file_path,
            line_start,
          ],
        ),
      ),
    ],
  );
}

function readAllNames(
  db: CodemapDatabase,
  loadedByPattern: readonly string[],
): Map<string, Names<ModuleExport>> {
  const inside = new Map<string, Map<string, string[]>>();
  const modules = new Set(loadedByPattern);
  for (const { module, file_path, name } of db
    .query<{ module: string; file_path: string | null; name: string }>(
      MODULES_SQL,
    )
    .all()) {
    modules.add(module);
    if (file_path === null) continue;
    const objects = inside.get(file_path) ?? new Map<string, string[]>();
    inside.set(file_path, objects);
    objects.set(name, [...(objects.get(name) ?? []), module]);
  }
  const withInside = (outer: readonly string[]): string[] => {
    const all = new Set(outer);
    for (const module of all) {
      for (const inner of inside.get(module)?.values() ?? []) {
        for (const one of inner) all.add(one);
      }
    }
    return [...all];
  };
  const namesOf = (
    objects: readonly string[],
    ends: readonly ModuleExport[],
  ): Names<ModuleExport> => ({
    ends,
    below: withInside(objects).map((module) => ({
      module,
      name: ANY_EXPORT,
      space: null,
    })),
    member: (name) =>
      namesOf(
        objects.flatMap((module) => inside.get(module)?.get(name) ?? []),
        objects.map((module) => ({ module, name, space: null })),
      ),
  });
  return new Map([...modules].map((module) => [module, namesOf([module], [])]));
}
