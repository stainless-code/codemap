import type { CodemapDatabase } from "../db";

export interface ClassMemberStep {
  step: number;
  ids: readonly number[];
}

export interface StepCall {
  step: number;
  call_id: number;
}

const IS_STATIC_SQL = (symbol: string): string =>
  `(${symbol}.signature GLOB 'static *')`;

const IS_PUBLIC_SQL = (symbol: string): string =>
  `(${symbol}.signature NOT GLOB 'private *' AND ${symbol}.signature NOT GLOB 'protected *'
      AND ${symbol}.name_column_end - ${symbol}.name_column_start != length(${symbol}.name) + 1)`;

const SAME_NAME_SQL = `
WITH
class_methods AS MATERIALIZED (
  SELECT step.value ->> 'step' AS step, mine.name, own.id AS class_id,
         ${IS_STATIC_SQL("mine")} AS is_static
  FROM json_each(?) step
  CROSS JOIN json_each(step.value, '$.ids') id
  CROSS JOIN symbols mine ON mine.id = id.value AND ${IS_PUBLIC_SQL("mine")}
  CROSS JOIN symbols own ON own.name = mine.parent_name AND own.file_path = mine.file_path
    AND own.class_scope_id = mine.class_scope_id AND own.kind != 'interface'
),
interface_members AS MATERIALIZED (
  SELECT wanted.name, wanted.id AS member_id, i.id AS interface_id
  FROM (SELECT DISTINCT name FROM class_methods) c
  CROSS JOIN symbols wanted ON wanted.name = c.name AND wanted.kind IN ('method', 'property')
  CROSS JOIN symbols i ON i.name = wanted.parent_name AND i.kind = 'interface'
    AND i.file_path = wanted.file_path AND i.class_scope_id = wanted.class_scope_id
  WHERE EXISTS (SELECT 1 FROM calls c WHERE c.callee_symbol_id = wanted.id)
)
SELECT step, class_id, is_static, member_id, interface_id
FROM interface_members CROSS JOIN class_methods USING (name)`;

const CALLS_OF_FITTING_INTERFACES_SQL = `
WITH RECURSIVE
same_name AS MATERIALIZED (
  SELECT value ->> 'step' AS step, value ->> 'class_id' AS class_id,
         value ->> 'is_static' AS is_static, value ->> 'member_id' AS member_id,
         value ->> 'interface_id' AS interface_id
  FROM json_each(?)
),
above(owner_id, id) AS (
  SELECT class_id, class_id FROM same_name
  UNION
  SELECT interface_id, interface_id FROM same_name
  UNION
  SELECT a.owner_id, h.base_symbol_id
  FROM above a CROSS JOIN symbols s ON s.id = a.id
  CROSS JOIN type_heritage h ON h.child_file_path = s.file_path AND h.child_name = s.name
    AND h.child_class_scope_id = s.class_scope_id AND h.relation = 'extends'
  WHERE h.base_symbol_id IS NOT NULL
),
class_members AS MATERIALIZED (
  SELECT DISTINCT a.owner_id AS class_id, m.name, ${IS_STATIC_SQL("m")} AS is_static
  FROM (SELECT DISTINCT class_id FROM same_name) c
  CROSS JOIN above a ON a.owner_id = c.class_id
  CROSS JOIN symbols s ON s.id = a.id
  CROSS JOIN symbols m ON m.file_path = s.file_path AND m.class_scope_id = s.class_scope_id
    AND m.id != s.id AND ${IS_PUBLIC_SQL("m")}
),
fitting AS MATERIALIZED (
  SELECT * FROM same_name n
  WHERE NOT EXISTS (
    SELECT 1 FROM above a CROSS JOIN symbols s ON s.id = a.id
    CROSS JOIN type_members t ON t.symbol_name = s.name AND t.file_path = s.file_path
    WHERE a.owner_id = n.interface_id AND t.is_optional = 0
      AND (t.name, n.is_static) NOT IN (
        SELECT m.name, m.is_static FROM class_members m WHERE m.class_id = n.class_id))
),
class_files(class_id, file_path) AS (
  SELECT f.class_id, s.file_path FROM fitting f CROSS JOIN symbols s ON s.id = f.class_id
  UNION
  SELECT f.class_id, r.file_path
  FROM (SELECT DISTINCT class_id FROM fitting) f
  CROSS JOIN bindings b ON b.resolved_symbol_id = f.class_id
  CROSS JOIN "references" r ON r.id = b.reference_id
),
interface_files(member_id, file_path) AS (
  SELECT f.member_id, s.file_path FROM fitting f CROSS JOIN symbols s ON s.id = f.member_id
  UNION
  SELECT f.member_id, r.file_path
  FROM (SELECT DISTINCT member_id, interface_id FROM fitting) f
  CROSS JOIN bindings b ON b.resolved_symbol_id = f.interface_id
  CROSS JOIN "references" r ON r.id = b.reference_id
  UNION
  SELECT f.member_id, c.file_path
  FROM (SELECT DISTINCT member_id FROM fitting) f
  CROSS JOIN calls c ON c.callee_symbol_id = f.member_id
),
near_class(class_id, file_path) AS MATERIALIZED (
  SELECT * FROM class_files
  UNION
  SELECT f.class_id, c.file_path
  FROM class_files f CROSS JOIN symbols s ON s.file_path = f.file_path
  CROSS JOIN calls c ON c.callee_symbol_id = s.id
),
near_interface(member_id, file_path) AS MATERIALIZED (
  SELECT * FROM interface_files
  UNION
  SELECT f.member_id, c.file_path
  FROM interface_files f CROSS JOIN symbols s ON s.file_path = f.file_path
  CROSS JOIN calls c ON c.callee_symbol_id = s.id
)
SELECT DISTINCT f.step, c.id AS call_id
FROM fitting f CROSS JOIN calls c ON c.callee_symbol_id = f.member_id
WHERE EXISTS (
  SELECT 1 FROM near_class k
  CROSS JOIN near_interface i ON i.member_id = f.member_id AND i.file_path = k.file_path
  WHERE k.class_id = f.class_id)`;

export function findCallsThroughUnnamedInterfaces(
  db: CodemapDatabase,
  steps: readonly ClassMemberStep[],
  namedMembers: ReadonlySet<number>,
): StepCall[] {
  if (steps.length === 0) return [];
  const sameName = db
    .query<{ member_id: number }>(SAME_NAME_SQL)
    .all(JSON.stringify(steps))
    .filter(({ member_id }) => !namedMembers.has(member_id));
  return sameName.length === 0
    ? []
    : db
        .query<StepCall>(CALLS_OF_FITTING_INTERFACES_SQL)
        .all(JSON.stringify(sameName));
}
