import type { CodemapDatabase } from "../db";
import type { ClassMemberStep, StepCall } from "./unnamed-interfaces";

const WRITTEN_KEY_SQL =
  "substr(c.callee_name, instr(c.callee_name, '[') + 1, length(c.callee_name) - instr(c.callee_name, '[') - 1)";

export const KNOWN_KEY_SQL = `CASE WHEN ${WRITTEN_KEY_SQL} GLOB '"*'
  THEN json_extract(${WRITTEN_KEY_SQL}, '$')
  ELSE (
    SELECT CASE
      WHEN named.kind = 'const' AND r.name = ${WRITTEN_KEY_SQL} AND NOT EXISTS (
        SELECT 1 FROM symbols other
        WHERE other.name = named.name AND other.file_path = named.file_path
          AND other.scope_local_id = named.scope_local_id
          AND other.kind IN ('const', 'let', 'var', 'param')
          AND (other.kind != 'const' OR other.value IS NOT named.value))
        THEN named.value
      WHEN named.kind = 'enum' THEN (
        SELECT member.value ->> 'value' FROM json_each(named.members) member
        WHERE r.name || '.' || (member.value ->> 'name') = ${WRITTEN_KEY_SQL})
      END
    FROM "references" r
    CROSS JOIN bindings b ON b.reference_id = r.id
    CROSS JOIN symbols named ON named.id = b.resolved_symbol_id
    WHERE r.file_path = c.file_path AND r.line_start = c.line_start
      AND r.column_start = c.column_start AND r.kind = 'value') END`;

const CALLS_THROUGH_KEYS_SQL = `
WITH RECURSIVE
key_calls AS MATERIALIZED (
  SELECT c.id, object.id AS object_id, object.kind IN ('class', 'interface') AS has_class,
         object.file_path, object.line_start, object.line_end, ${KNOWN_KEY_SQL} AS key
  FROM calls c
  LEFT JOIN symbols object ON object.id = c.receiver_symbol_id
  WHERE c.callee_resolution_kind = 'key'
),
objects AS MATERIALIZED (
  SELECT DISTINCT object_id FROM key_calls WHERE has_class
),
bases(object_id, id) AS (
  SELECT object_id, object_id FROM objects
  UNION
  SELECT a.object_id, h.base_symbol_id
  FROM bases a CROSS JOIN symbols s ON s.id = a.id
  CROSS JOIN type_heritage h ON h.child_file_path = s.file_path AND h.child_name = s.name
    AND h.child_class_scope_id = s.class_scope_id
  WHERE h.base_symbol_id IS NOT NULL
),
heirs(object_id, id) AS (
  SELECT object_id, object_id FROM objects
  UNION
  SELECT a.object_id, child.id
  FROM heirs a CROSS JOIN type_heritage h ON h.base_symbol_id = a.id
  CROSS JOIN symbols child ON child.name = h.child_name AND child.file_path = h.child_file_path
    AND child.class_scope_id = h.child_class_scope_id
),
related(object_id, id) AS MATERIALIZED (
  SELECT * FROM bases UNION SELECT * FROM heirs
),
members AS MATERIALIZED (
  SELECT step.value ->> 'step' AS step, m.name, m.file_path, m.line_start,
         m.class_scope_id, own.id AS holder_id
  FROM json_each(?) step
  CROSS JOIN json_each(step.value, '$.ids') id
  CROSS JOIN symbols m ON m.id = id.value AND m.name != 'constructor'
    AND m.name_column_end - m.name_column_start != length(m.name) + 1
  LEFT JOIN symbols own ON own.name = m.parent_name AND own.file_path = m.file_path
    AND own.class_scope_id IS m.class_scope_id AND own.id != m.id
)
SELECT DISTINCT m.step, k.id AS call_id
FROM key_calls k CROSS JOIN members m
WHERE CASE
  WHEN k.key != m.name THEN 0
  WHEN k.has_class THEN EXISTS (
    SELECT 1 FROM related r WHERE r.object_id = k.object_id AND r.id = m.holder_id)
  ELSE k.key IS NOT NULL OR m.class_scope_id IS NULL AND m.file_path = k.file_path
    AND m.line_start BETWEEN k.line_start AND k.line_end
END`;

export const findCallsThroughKeys = (
  db: CodemapDatabase,
  steps: readonly ClassMemberStep[],
): StepCall[] =>
  steps.length === 0
    ? []
    : db.query<StepCall>(CALLS_THROUGH_KEYS_SQL).all(JSON.stringify(steps));
