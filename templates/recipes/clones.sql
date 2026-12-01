WITH params(min_tokens, min_count, path_prefix) AS (
  SELECT ?, ?, ?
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
    AND (p.path_prefix = '' OR i.file_path LIKE p.path_prefix || '%')
),
scoped AS (
  SELECT
    filtered.*,
    COUNT(*) OVER (PARTITION BY group_id) AS instance_count
  FROM filtered
)
SELECT
  group_id,
  mode,
  token_length,
  instance_count,
  file_path,
  line_start,
  line_end
FROM scoped
WHERE instance_count >= (SELECT min_count FROM params)
ORDER BY token_length DESC, instance_count DESC, group_id, file_path, line_start
LIMIT 50;
