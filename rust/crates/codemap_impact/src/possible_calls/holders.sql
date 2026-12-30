WITH holders(step, is_target, id, name) AS MATERIALIZED (
  SELECT step.value ->> 'step', step.value ->> 'is_target', s.id, s.name
  FROM json_each(?) step
  CROSS JOIN symbols s ON s.name = step.value ->> 'holder'
    AND s.file_path = step.value ->> 'file_path' AND s.scope_local_id = 0
)
SELECT step, id AS symbol_id FROM holders
UNION
SELECT h.step, made.id
FROM holders h
CROSS JOIN calls c ON h.is_target AND c.callee_name = h.name AND c.is_constructor_call = 1
  AND c.scope_local_id = 0
CROSS JOIN "references" r ON r.file_path = c.file_path
  AND r.line_start = c.line_start AND r.column_start = c.column_start
CROSS JOIN bindings b ON b.reference_id = r.id AND b.resolved_symbol_id = h.id
CROSS JOIN symbols made ON made.file_path = c.file_path
  AND made.is_exported = 1 AND made.scope_local_id = 0
  AND c.line_start BETWEEN made.line_start AND made.line_end
  AND made.value_type ->> 0 = c.callee_name AND made.value_type ->> 1 = 'new'
