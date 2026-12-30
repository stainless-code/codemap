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
    AND other.kind IN ('const', 'let', 'var', 'function', 'class'))
