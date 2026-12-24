WITH params(min_score, min_nesting, row_limit) AS (
  SELECT COALESCE(?, 15), COALESCE(?, 0), COALESCE(?, 50)
)
SELECT
  name,
  kind,
  file_path,
  line_start,
  line_end,
  cognitive_complexity,
  complexity,
  nesting_depth
FROM symbols
CROSS JOIN params p
WHERE cognitive_complexity IS NOT NULL
  AND cognitive_complexity >= p.min_score
  AND nesting_depth >= p.min_nesting
ORDER BY cognitive_complexity DESC, complexity DESC, file_path, name, line_start
LIMIT (SELECT row_limit FROM params)
