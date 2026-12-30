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
      AND (e.is_re_export = 1 OR e.file_path = own.file_path))
