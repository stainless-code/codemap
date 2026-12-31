WITH params(imported_name, module) AS (SELECT ?, ?)
SELECT
  s.file_path,
  s.source,
  s.line AS line_start,
  s.column_start,
  s.column_end,
  s.imported_name,
  s.local_name,
  s.kind,
  s.is_type_only
FROM import_specifiers s
JOIN imports i ON i.id = s.import_id
CROSS JOIN params p
WHERE s.imported_name = p.imported_name
  AND (
    p.module IS NULL
    OR p.module = ''
    OR s.source = p.module
    OR i.resolved_path = p.module
    OR EXISTS (
      SELECT 1
      FROM re_export_chains c
      WHERE c.from_file = i.resolved_path
        AND c.from_name = s.imported_name
        AND c.to_file = p.module
    )
  )
ORDER BY s.file_path, s.line, s.column_start;
