SELECT step.value ->> 'step' AS step, object.id, s.id
FROM json_each(?) step
CROSS JOIN json_each(step.value, '$.ids') id
CROSS JOIN symbols s ON s.id = id.value
CROSS JOIN scopes own ON own.file_path = s.file_path AND own.local_id = s.scope_local_id
CROSS JOIN symbols object ON object.file_path = s.file_path
  AND object.kind IN ('const', 'let', 'var', 'namespace')
  AND object.line_start <= s.line_start AND object.line_end >= s.line_end
  AND object.scope_local_id = own.parent_local_id
  -- In `const app = create({ save() {} })` the function isn't in `app`.
  AND (json_type(object.value_type) IS NOT 'array'
    OR object.value_type ->> 0 = 'Object' AND object.value_type ->> 1 = '.freeze')
