WITH params(name, replacement, in_file) AS (
  SELECT ?, ?, ?
),
target_symbols AS (
  SELECT s.*
  FROM symbols s
  CROSS JOIN params p
  WHERE s.name = p.name
    AND s.kind = 'function'
    AND s.parent_name IS NULL
    AND (p.in_file IS NULL OR s.file_path LIKE p.in_file || '%')
)
SELECT
  s.file_path,
  s.name,
  s.line_start,
  s.line_start AS line_end,
  'jsdoc' AS edit_kind,
  s.name_column_start AS edit_column_start,
  '/** @deprecated Use ' || p.replacement || ' */' AS edit_prefix,
  'definition' AS location_kind,
  0 AS chain_depth
FROM target_symbols s
CROSS JOIN params p
ORDER BY s.file_path, s.line_start;
