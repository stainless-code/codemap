import type { CodemapDatabase } from "../db";
import {
  findImportsInComponents,
  findImportsToNoFile,
} from "./importable-steps";
import { findModuleObjectUses, readMembers } from "./module-object-uses";
import { NOT_IMPORT_OR_EXPORT_SQL } from "./reference-sql";

export interface ObjectFunctionCall {
  call_id: number;
  function_id: number;
}

interface ObjectFunction {
  id: number;
  object_id: number;
  path: string[];
}

interface ObjectUse {
  id: number;
  written: string;
  taken_members: string | null;
  functions: readonly ObjectFunction[];
}

const FUNCTIONS_SQL = `
  SELECT f.id, f.object_path, object.id AS object_id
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
  CROSS JOIN bindings b ON b.resolved_symbol_id = object.value
  CROSS JOIN "references" r ON r.id = b.reference_id
  WHERE r.kind != 'type' AND r.is_write = 0 AND ${NOT_IMPORT_OR_EXPORT_SQL}`;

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
): ObjectFunctionCall[] {
  if (functionIds.length === 0) return [];
  const functions = db
    .query<{ id: number; object_id: number; object_path: string }>(
      FUNCTIONS_SQL,
    )
    .all(JSON.stringify(functionIds))
    .map(({ object_path, ...ids }) => ({
      ...ids,
      path: object_path.split(".").slice(1),
    }));
  const functionsOf = Map.groupBy(functions, ({ object_id }) => object_id);
  const objectIds = [...functionsOf.keys()];
  const throughModule = findModuleObjectUses(db, objectIds);
  const unclear = new Set(throughModule.unclear.map((use) => use.symbol_id));
  const uses = db
    .query<Omit<ObjectUse, "functions"> & { object_id: number }>(USES_SQL)
    .all(JSON.stringify(objectIds))
    .map(({ object_id, ...use }) => ({
      ...use,
      functions: functionsOf.get(object_id)!,
    }));
  for (const { symbol_id, id, name } of throughModule.uses) {
    if (id === undefined) unclear.add(symbol_id);
    else {
      uses.push({
        id,
        written: name,
        taken_members: null,
        functions: functionsOf.get(symbol_id)!,
      });
    }
  }
  const { calls, replaceable } = followMembers(db, uses);
  const isCertain = ({ id, object_id }: ObjectFunction) =>
    !replaceable.has(id) && !unclear.has(object_id);
  const importables = functions.filter(isCertain).map((each) => ({
    step: each.id,
    symbol_id: each.object_id,
    is_target: true,
  }));
  const unread = new Set(
    [
      ...findImportsInComponents(db, importables),
      ...findImportsToNoFile(db, importables),
    ].map(({ step }) => step),
  );
  const certain = new Set(
    importables.flatMap(({ step }) => (unread.has(step) ? [] : step)),
  );
  return calls.filter(({ function_id }) => certain.has(function_id));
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
    const inside: ObjectUse[] = [];
    for (const { id, written, taken_members, functions } of objects) {
      const member = members.get(id);
      if (member === undefined) {
        const taken = taken_members && (JSON.parse(taken_members) as string[]);
        for (const { id: functionId, path } of functions) {
          if (!taken || taken.includes(path[depth]!)) {
            replaceable.add(functionId);
          }
        }
        continue;
      }
      const named = functions.filter(({ path }) => path[depth] === member.name);
      if (named.length === 0) continue;
      inside.push({
        id: member.id,
        written: `${written}.${member.name}`,
        taken_members: null,
        functions: named,
      });
    }
    const usesOfMembers = new Map(
      db
        .query<{ id: number; call_id: number | null; is_written: number }>(
          MEMBER_USES_SQL,
        )
        .all(JSON.stringify(inside.map(({ id }) => id)))
        .map((use) => [use.id, use]),
    );
    objects = inside.flatMap((member) => {
      const { call_id, is_written } = usesOfMembers.get(member.id)!;
      const { here = [], deeper = [] } = Object.groupBy(
        member.functions,
        ({ path }) => (path.length === depth + 1 ? "here" : "deeper"),
      );
      for (const { id } of is_written ? member.functions : []) {
        replaceable.add(id);
      }
      for (const { id } of call_id === null ? [] : here) {
        calls.push({ call_id: call_id!, function_id: id });
      }
      return deeper.length === 0 ? [] : { ...member, functions: deeper };
    });
  }
  return { calls, replaceable };
}
