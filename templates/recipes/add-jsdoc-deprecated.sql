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
    AND s.line_text IS NOT NULL
    AND (p.in_file IS NULL OR s.file_path LIKE p.in_file || '%')
),
definition_rows AS (
  SELECT
    s.file_path,
    s.line_start,
    s.line_start AS line_end,
    s.line_text AS before_pattern,
    substr(s.line_text, 1, length(s.line_text) - length(ltrim(s.line_text, ' ' || char(9)))) ||
      '/** @deprecated Use ' || p.replacement || ' */' || char(10) || s.line_text AS after_pattern,
    'definition' AS location_kind,
    0 AS chain_depth
  FROM target_symbols s
  CROSS JOIN params p
  WHERE (
      ltrim(s.line_text, ' ' || char(9)) GLOB 'function*'
      OR ltrim(s.line_text, ' ' || char(9)) GLOB 'async*'
      OR ltrim(s.line_text, ' ' || char(9)) GLOB 'export*'
      OR ltrim(s.line_text, ' ' || char(9)) GLOB 'declare*'
    )
    AND (
      rtrim(substr(s.line_text, 1, s.name_column_start), ' ' || char(9)) LIKE '%function'
      OR rtrim(substr(s.line_text, 1, s.name_column_start), ' ' || char(9)) LIKE '%function*'
    )
)
SELECT *
FROM definition_rows
ORDER BY file_path, line_start;
