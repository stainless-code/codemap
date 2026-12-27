import type { CodemapDatabase } from "../db";
import type { ClassMemberStep, StepCall } from "./unnamed-interfaces";

const CALLS_THROUGH_KEYS_SQL = `
WITH RECURSIVE
key_calls AS MATERIALIZED (
  SELECT c.id, object.id AS object_id, object.kind IN ('class', 'interface') AS has_class,
         object.file_path, object.line_start, object.line_end, constant.value AS key
  FROM calls c
  LEFT JOIN symbols object ON object.id = c.receiver_symbol_id
  LEFT JOIN "references" r ON r.file_path = c.file_path AND r.line_start = c.line_start
    AND r.column_start = c.column_start AND r.column_end = c.column_end AND r.kind = 'value'
  LEFT JOIN bindings b ON b.reference_id = r.id
  LEFT JOIN symbols constant ON constant.id = b.resolved_symbol_id AND constant.kind = 'const'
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
  ELSE k.key = m.name OR m.class_scope_id IS NULL AND m.file_path = k.file_path
    AND m.line_start BETWEEN k.line_start AND k.line_end
END`;

export const findCallsThroughKeys = (
  db: CodemapDatabase,
  steps: readonly ClassMemberStep[],
): StepCall[] =>
  steps.length === 0
    ? []
    : db.query<StepCall>(CALLS_THROUGH_KEYS_SQL).all(JSON.stringify(steps));
