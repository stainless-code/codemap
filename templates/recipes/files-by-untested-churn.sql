WITH params(row_limit, path_prefix) AS (
  SELECT ?, ?
),
complex AS (
  SELECT file_path, MAX(complexity) AS max_complexity
  FROM symbols
  WHERE complexity IS NOT NULL
  GROUP BY file_path
),
covered AS (
  SELECT
    file_path,
    SUM(hit_statements) AS hit_statements,
    SUM(total_statements) AS total_statements
  FROM coverage
  GROUP BY file_path
  HAVING SUM(total_statements) > 0
)
SELECT
  h.file_path,
  h.weighted_commits,
  h.commit_count,
  x.max_complexity,
  ROUND(100.0 * v.hit_statements / v.total_statements, 2) AS coverage_pct,
  v.hit_statements,
  v.total_statements,
  ROUND(
    h.weighted_commits * x.max_complexity * (1 - 1.0 * v.hit_statements / v.total_statements),
    2
  ) AS untested_churn_score
FROM file_churn h
JOIN complex x ON x.file_path = h.file_path
JOIN covered v ON v.file_path = h.file_path
CROSS JOIN params p
WHERE h.file_path NOT IN (SELECT path FROM test_files)
  AND (p.path_prefix = '' OR substr(h.file_path, 1, length(p.path_prefix)) = p.path_prefix)
ORDER BY untested_churn_score DESC, h.file_path
LIMIT (SELECT row_limit FROM params);
