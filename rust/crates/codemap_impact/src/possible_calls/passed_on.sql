WITH steps AS MATERIALIZED (SELECT key, value FROM json_each(?))
SELECT step.key AS step, r.file_path, r.line_start, r.kind = 'jsx' AS is_jsx,
       MIN(r.column_start) AS column_start, r.name, id.value AS symbol_id
FROM steps step
CROSS JOIN json_each(step.value, '$.ids') id
CROSS JOIN bindings b ON b.resolved_symbol_id = id.value
CROSS JOIN "references" r ON r.id = b.reference_id
WHERE r.kind IN ('value', 'jsx') AND r.is_write = 0
  AND NOT EXISTS (
    SELECT 1 FROM calls c
    WHERE c.file_path = r.file_path AND c.line_start = r.line_start
      AND c.column_start = r.column_start)
  AND NOT EXISTS (
    SELECT 1 FROM type_heritage h
    WHERE h.base_symbol_id = id.value AND h.child_file_path = r.file_path
      AND h.child_line_start = r.line_start)
  AND NOT EXISTS (
    SELECT 1 FROM symbols own
    CROSS JOIN "references" m ON m.file_path = own.file_path
      AND m.line_start = r.line_start AND m.column_start = r.column_end + 1
      AND m.kind = 'member' AND m.is_write = 1
    WHERE own.id = id.value AND own.file_path = r.file_path)
  AND {not_import_or_export}
  AND {not_closing_tag}
GROUP BY step.key, r.file_path, r.line_start, id.value
UNION ALL
-- `exports.save = function () {{}}`: an import of it isn't followed.
SELECT step.key, s.file_path, s.name_line, 0, s.name_column_start, s.name, s.id
FROM steps step
CROSS JOIN json_each(step.value, '$.unnamed_ids') id
CROSS JOIN symbols s ON s.id = id.value
CROSS JOIN "references" e ON e.file_path = s.file_path AND e.line_start = s.name_line
  AND e.column_end + 1 = s.name_column_start AND e.name = 'exports'
ORDER BY 1, 2, 3
