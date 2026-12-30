SELECT s.name, COUNT(DISTINCT r.id) AS uses
FROM json_each(?) wanted
CROSS JOIN symbols s ON s.name = wanted.value AND s.signature = s.name
  AND s.kind IN ('const', 'let', 'var', 'param')
  AND s.id NOT IN (SELECT value FROM json_each(?))
CROSS JOIN bindings b ON b.resolved_symbol_id = s.id
CROSS JOIN "references" r ON r.id = b.reference_id AND r.kind = 'value' AND r.is_write = 0
WHERE (r.line_start, r.column_start) != (s.name_line, s.name_column_start)
  AND NOT EXISTS (
    SELECT 1 FROM calls c
    WHERE c.file_path = r.file_path AND c.line_start = r.line_start
      AND c.column_start = r.column_start)
GROUP BY s.name
