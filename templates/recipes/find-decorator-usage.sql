WITH params(name) AS (SELECT ?)
SELECT
  d.file_path,
  d.target_kind,
  d.name,
  d.line,
  d.column_start,
  d.target_symbol_id,
  s.name AS target_name,
  d.args_text
FROM decorators d
CROSS JOIN params p
LEFT JOIN symbols s ON s.id = d.target_symbol_id
WHERE p.name IS NULL OR d.name = p.name
ORDER BY d.file_path, d.line, d.column_start;
