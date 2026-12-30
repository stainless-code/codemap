WITH params(min_count, path_prefix, min_body_lines, include_tests, group_limit) AS (
  SELECT ?, ?, ?, ?, ?
),
filtered AS (
  SELECT s.*
  FROM symbols s
  CROSS JOIN params p
  WHERE s.body_hash IS NOT NULL
    AND (p.path_prefix = '' OR substr(s.file_path, 1, length(p.path_prefix)) = p.path_prefix)
    AND COALESCE(s.body_line_count, 0) >= p.min_body_lines
    AND (p.include_tests OR s.file_path NOT IN (SELECT path FROM test_files))
),
grouped AS (
  SELECT
    body_hash,
    COUNT(*) AS duplicate_count,
    SUM(body_line_count) - MAX(body_line_count) AS repeated_lines
  FROM filtered
  GROUP BY body_hash
  HAVING COUNT(*) >= (SELECT min_count FROM params)
),
top_groups AS (
  SELECT *
  FROM grouped
  ORDER BY repeated_lines DESC, duplicate_count DESC, body_hash
  LIMIT (SELECT group_limit FROM params)
),
places AS (
  SELECT
    s.*,
    g.duplicate_count,
    g.repeated_lines,
    ROW_NUMBER() OVER (
      PARTITION BY s.body_hash
      ORDER BY s.file_path, s.name, s.line_start
    ) AS place
  FROM filtered s
  INNER JOIN top_groups g ON g.body_hash = s.body_hash
)
SELECT
  name,
  kind,
  file_path,
  line_start,
  line_end,
  body_hash,
  body_line_count,
  duplicate_count
FROM places
WHERE place <= 10 OR (SELECT group_limit FROM params) < 0
ORDER BY repeated_lines DESC, duplicate_count DESC, body_hash, place;
