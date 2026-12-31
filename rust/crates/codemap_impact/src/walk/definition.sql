s.id, s.file_path, s.name, s.parent_name, {kind} AS kind,
s.line_start, s.line_end, s.scope_local_id,
s.name_column_start, s.name_column_end, s.signature, s.object_path,
s.kind IN ('method', 'getter', 'setter', 'property') AND EXISTS (
  SELECT 1 FROM scopes own
  WHERE own.file_path = s.file_path
    AND own.local_id = s.scope_local_id AND own.kind = 'method'
) AS is_member,
s.kind = 'function' AND s.scope_local_id != 0 AND EXISTS (
  SELECT 1 FROM scopes own
  WHERE own.file_path = s.file_path
    AND own.local_id = s.scope_local_id AND own.kind = 'namespace'
) OR s.kind = 'function' AND s.signature GLOB 'global *' AS is_in_namespace
