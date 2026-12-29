import type { CodemapDatabase } from "../db";
import {
  findImportsInComponents,
  findImportsToNoFile,
} from "./importable-steps";
import { readMembers } from "./module-object-uses";
import type { ModuleObjectSearch } from "./module-object-uses";

export interface ObjectFunctionCall {
  call_id: number;
  function_id: number;
}

interface ObjectFunction {
  id: number;
  object_id: number;
  is_exported: number;
  path: string[];
}

interface MemberHolder {
  id: number;
  written: string;
  taken_members: string | null;
}

interface MemberUse {
  id: number;
  call_id: number | null;
  is_written: number;
}

interface DirectUse extends MemberHolder {
  object_id: number;
}

interface ObjectUse extends MemberHolder {
  functions: readonly ObjectFunction[];
}

const FUNCTIONS_SQL = `
  SELECT f.id, f.object_path, object.id AS object_id, object.is_exported
  FROM json_each(?) wanted
  CROSS JOIN symbols f ON f.id = wanted.value
  CROSS JOIN symbols object ON object.file_path = f.file_path AND object.scope_local_id = 0
    AND object.name = substr(f.object_path, 1, instr(f.object_path, '.') - 1)
    AND object.kind = 'const'
  WHERE NOT EXISTS (
    SELECT 1 FROM symbols other
    WHERE other.name = object.name AND other.file_path = object.file_path
      AND other.scope_local_id = 0 AND other.id != object.id
      AND other.kind IN ('const', 'let', 'var', 'function', 'class'))`;

const USES_SQL = `
  SELECT b.resolved_symbol_id AS object_id, r.id, r.name AS written, r.taken_members
  FROM json_each(?) object
  CROSS JOIN symbols own ON own.id = object.value
  CROSS JOIN bindings b ON b.resolved_symbol_id = own.id
  CROSS JOIN "references" r ON r.id = b.reference_id
  WHERE r.kind != 'type' AND r.is_write = 0
    AND NOT EXISTS (
      SELECT 1 FROM import_specifiers i
      WHERE i.file_path = r.file_path
        AND (i.line = r.line_start AND i.column_start = r.column_start
          OR i.imported_line = r.line_start AND i.imported_column = r.column_start))
    AND NOT EXISTS (
      SELECT 1 FROM exports e
      WHERE e.file_path = r.file_path
        AND e.local_line = r.line_start AND e.local_column = r.column_start
        AND (e.is_re_export = 1 OR e.file_path = own.file_path))`;

const MEMBER_USES_SQL = `
  SELECT m.id, c.id AS call_id, EXISTS (
    SELECT 1 FROM "references" w
    WHERE w.file_path = m.file_path AND w.line_start = m.line_start
      AND w.column_start = m.column_start AND w.is_write = 1) AS is_written
  FROM json_each(?) wanted
  CROSS JOIN "references" m ON m.id = wanted.value
  LEFT JOIN calls c ON c.file_path = m.file_path AND c.line_start = m.line_start
    AND c.column_start = m.column_start`;

export function findCertainCallsInObjects(
  db: CodemapDatabase,
  functionIds: readonly number[],
  findModuleObjectUses: ModuleObjectSearch,
): ObjectFunctionCall[] {
  const functions = readFunctions(db, functionIds);
  if (functions.length === 0) return [];
  const { uses, unclear } = findModuleObjectUses(
    functions.flatMap(({ object_id, is_exported }) =>
      is_exported ? object_id : [],
    ),
  );
  const handedOn = new Set(
    [...unclear, ...uses.filter(({ id }) => id === undefined)].map(
      ({ symbol_id }) => symbol_id,
    ),
  );
  const functionsOf = Map.groupBy(
    functions.filter(({ object_id }) => !handedOn.has(object_id)),
    ({ object_id }) => object_id,
  );
  const directUses = db
    .query<DirectUse>(USES_SQL)
    .all(JSON.stringify([...functionsOf.keys()]));
  const { calls, replaceable } = followMembers(
    db,
    [
      ...directUses,
      ...uses.flatMap(({ symbol_id: object_id, id, written }) =>
        id === undefined ? [] : { id, object_id, written, taken_members: null },
      ),
    ].flatMap(({ object_id, ...use }) => {
      const inObject = functionsOf.get(object_id);
      return inObject === undefined ? [] : { ...use, functions: inObject };
    }),
  );
  const found = calls.filter(
    ({ function_id }) => !replaceable.has(function_id),
  );
  const unread = findUnreadImports(db, functions, found);
  return found.filter(({ function_id }) => !unread.has(function_id));
}

const readFunctions = (
  db: CodemapDatabase,
  ids: readonly number[],
): ObjectFunction[] =>
  ids.length === 0
    ? []
    : db
        .query<Omit<ObjectFunction, "path"> & { object_path: string }>(
          FUNCTIONS_SQL,
        )
        .all(JSON.stringify(ids))
        .map(({ object_path, ...found }) => ({
          ...found,
          path: object_path.split(".").slice(1),
        }));

function findUnreadImports(
  db: CodemapDatabase,
  functions: readonly ObjectFunction[],
  calls: readonly ObjectFunctionCall[],
): ReadonlySet<number> {
  const called = new Set(calls.map(({ function_id }) => function_id));
  const importables = functions
    .filter(({ id, is_exported }) => is_exported && called.has(id))
    .map(({ id, object_id }) => ({
      step: id,
      symbol_id: object_id,
      is_target: true,
    }));
  if (importables.length === 0) return new Set();
  return new Set(
    [
      ...findImportsInComponents(db, importables),
      ...findImportsToNoFile(db, importables),
    ].map(({ step }) => step),
  );
}

function followMembers(
  db: CodemapDatabase,
  uses: readonly ObjectUse[],
): { calls: ObjectFunctionCall[]; replaceable: ReadonlySet<number> } {
  const calls: ObjectFunctionCall[] = [];
  const replaceable = new Set<number>();
  let objects = uses;
  for (let depth = 0; objects.length > 0; depth++) {
    const members = readMembers(db, objects);
    const usesOfMembers = new Map(
      db
        .query<MemberUse>(MEMBER_USES_SQL)
        .all(JSON.stringify([...members.values()].map(({ id }) => id)))
        .map((use) => [use.id, use]),
    );
    objects = objects.flatMap(({ id, written, taken_members, functions }) => {
      const member = members.get(id);
      const use = member && usesOfMembers.get(member.id);
      const isRead = use ? !use.is_written : taken_members === "[]";
      if (!isRead) {
        for (const each of functions) replaceable.add(each.id);
      }
      if (!isRead || !use || !member) return [];
      const named = functions.filter(({ path }) => path[depth] === member.name);
      const { here = [], deeper = [] } = Object.groupBy(named, ({ path }) =>
        path.length === depth + 1 ? "here" : "deeper",
      );
      const { call_id } = use;
      if (call_id !== null) {
        for (const each of here) calls.push({ call_id, function_id: each.id });
      }
      return deeper.length === 0
        ? []
        : {
            id: member.id,
            written: `${written}.${member.name}`,
            taken_members: null,
            functions: deeper,
          };
    });
  }
  return { calls, replaceable };
}
