export const NOT_IMPORT_OR_EXPORT_SQL = `NOT EXISTS (
      SELECT 1 FROM import_specifiers i
      WHERE i.file_path = r.file_path
        AND (i.line = r.line_start AND i.column_start = r.column_start
          OR i.imported_line = r.line_start AND i.imported_column = r.column_start)
    )
    AND NOT EXISTS (
      SELECT 1 FROM exports e
      WHERE e.file_path = r.file_path
        AND (e.local_line = r.line_start AND e.local_column = r.column_start
          OR e.line_start = r.line_start AND e.column_start = r.column_start)
    )`;

export const NOT_CLOSING_TAG_SQL = `(r.kind != 'jsx' OR EXISTS (
  SELECT 1 FROM jsx_elements e
  WHERE e.file_path = r.file_path AND e.line_start = r.line_start
    AND e.column_start = r.column_start))`;
