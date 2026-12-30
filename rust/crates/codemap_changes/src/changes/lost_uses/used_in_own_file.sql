SELECT s.file_path, s.name
FROM json_each(?) changed
CROSS JOIN symbols s ON s.file_path = changed.value
WHERE s.is_exported = 1 AND s.scope_local_id = 0 AND EXISTS (
  SELECT 1 FROM "references" r
  WHERE r.name = s.name AND r.file_path = s.file_path
    AND r.line_start NOT BETWEEN s.line_start AND s.line_end
    AND {NOT_IMPORT_OR_EXPORT}
)
