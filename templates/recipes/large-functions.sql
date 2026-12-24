WITH params(min_lines, path_prefix, row_limit) AS (
  SELECT ?, ?, COALESCE(?, 50)
)
SELECT
  name,
  kind,
  file_path,
  line_start,
  line_end,
  body_line_count,
  param_count,
  complexity,
  nesting_depth
FROM symbols
CROSS JOIN params p
WHERE body_line_count IS NOT NULL
  AND body_line_count >= p.min_lines
  AND (p.path_prefix = '' OR substr(file_path, 1, length(p.path_prefix)) = p.path_prefix)
ORDER BY body_line_count DESC, file_path, line_start, name
LIMIT (SELECT row_limit FROM params)
