WITH params(min_tokens, min_count, path_prefix, include_tests) AS (
  SELECT ?, ?, ?, ?
),
test_files(path) AS (
  SELECT f.path
  FROM files f
  WHERE '/' || f.path GLOB '*/__tests__/*'
    OR '/' || f.path GLOB '*/__mocks__/*'
    OR '/' || f.path GLOB '*/test/*'
    OR '/' || f.path GLOB '*/tests/*'
    OR f.path GLOB '*.test.*'
    OR f.path GLOB '*.spec.*'
    OR f.path GLOB '*.e2e.*'
    OR EXISTS (SELECT 1 FROM test_suites ts WHERE ts.file_path = f.path)
),
filtered AS (
  SELECT
    g.id AS group_id,
    g.mode,
    g.token_length,
    i.file_path,
    i.line_start,
    i.line_end
  FROM clone_groups g
  JOIN clone_instances i ON i.group_id = g.id
  CROSS JOIN params p
  WHERE g.token_length >= p.min_tokens
    AND (p.path_prefix = '' OR substr(i.file_path, 1, length(p.path_prefix)) = p.path_prefix)
    AND (p.include_tests OR i.file_path NOT IN (SELECT path FROM test_files))
),
scoped AS (
  SELECT
    filtered.*,
    COUNT(*) OVER (PARTITION BY group_id) AS instance_count
  FROM filtered
),
grouped AS (
  SELECT DISTINCT group_id, mode, token_length, instance_count FROM scoped
),
top_groups AS (
  SELECT group_id, mode, token_length, instance_count, COUNT(*) OVER () AS total_groups
  FROM grouped
  CROSS JOIN params p
  WHERE instance_count >= p.min_count
  ORDER BY token_length DESC, instance_count DESC, group_id
  LIMIT 50
)
SELECT
  s.group_id,
  s.mode,
  s.token_length,
  s.instance_count,
  s.file_path,
  s.line_start,
  s.line_end,
  t.total_groups
FROM scoped s
JOIN top_groups t ON t.group_id = s.group_id
ORDER BY s.token_length DESC, s.instance_count DESC, s.group_id, s.file_path, s.line_start;
