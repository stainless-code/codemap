-- A search by the line, because a file can have thousands of exports. Few names stand on
-- another line than their import or export.
NOT EXISTS (
  SELECT 1 FROM import_specifiers i
  WHERE i.file_path = r.file_path AND i.line = r.line_start
    AND (i.column_start = r.column_start OR i.imported_line = i.line AND i.imported_column = r.column_start)
)
AND NOT EXISTS (
  SELECT 1 FROM import_specifiers i
  WHERE i.file_path = r.file_path AND i.imported_line = r.line_start AND i.imported_line <> i.line
    AND i.imported_column = r.column_start
)
AND NOT EXISTS (
  SELECT 1 FROM exports e
  WHERE e.file_path = r.file_path AND e.line_start = r.line_start
    AND (e.column_start = r.column_start OR e.local_line = e.line_start AND e.local_column = r.column_start)
)
AND NOT EXISTS (
  SELECT 1 FROM exports e
  WHERE e.file_path = r.file_path AND e.local_line = r.line_start AND e.local_line <> e.line_start
    AND e.local_column = r.column_start
)
