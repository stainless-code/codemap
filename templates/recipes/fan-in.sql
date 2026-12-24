WITH params(without_barrels, row_limit) AS (
  SELECT ?, COALESCE(?, 15)
),
importers AS (
  SELECT to_path, COUNT(*) AS fan_in
  FROM dependencies
  GROUP BY to_path
)
SELECT i.to_path, i.fan_in, m.coverage_pct
FROM importers i
-- Outer join on the table itself: without coverage data the ranking still counts.
LEFT JOIN (
  SELECT
    file_path,
    ROUND(100.0 * SUM(hit_statements) / NULLIF(SUM(total_statements), 0), 2) AS coverage_pct
  FROM coverage
  GROUP BY file_path
) m ON m.file_path = i.to_path
LEFT JOIN files f ON f.path = i.to_path
CROSS JOIN params p
WHERE NOT (p.without_barrels AND COALESCE(f.is_barrel, 0) = 1)
ORDER BY i.fan_in DESC, i.to_path ASC
LIMIT (SELECT row_limit FROM params)
