WITH
params(min_tokens, path_prefix, row_limit, include_tests) AS (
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
-- With the tests left out, one place alone is no copy. A copy outside
-- path_prefix still makes a file inside it a hotspot.
copied_groups AS MATERIALIZED (
  SELECT i.group_id
  FROM clone_instances i
  CROSS JOIN params p
  WHERE p.include_tests OR i.file_path NOT IN (SELECT path FROM test_files)
  GROUP BY i.group_id
  HAVING COUNT(*) > 1
),
filtered AS (
  SELECT
    g.id AS group_id,
    i.file_path,
    i.token_start,
    i.token_length,
    g.mode
  FROM clone_groups g
  JOIN clone_instances i ON i.group_id = g.id
  CROSS JOIN params p
  WHERE g.token_length >= p.min_tokens
    AND (p.path_prefix = '' OR substr(i.file_path, 1, length(p.path_prefix)) = p.path_prefix)
    AND (p.include_tests OR i.file_path NOT IN (SELECT path FROM test_files))
    AND g.id IN (SELECT group_id FROM copied_groups)
),
file_hash AS (
  SELECT DISTINCT flt.file_path, f.content_hash, flt.mode
  FROM filtered flt
  JOIN files f ON f.path = flt.file_path
),
code_toks AS (
  SELECT
    w.file_path,
    w.mode,
    CAST(j.key AS INTEGER) AS pos,
    ROW_NUMBER() OVER (PARTITION BY w.file_path, w.mode ORDER BY CAST(j.key AS INTEGER)) AS rank
  FROM file_hash w
  JOIN clone_token_streams s ON s.content_hash = w.content_hash AND s.mode = w.mode
  , json_each(s.tokens) j
  WHERE j.value NOT IN ('/','hole') AND j.value NOT GLOB 'f:*'
),
tot_per_mode AS (
  SELECT file_path, mode, MAX(rank) AS mode_total FROM code_toks GROUP BY file_path, mode
),
tot AS (
  SELECT file_path, SUM(mode_total) AS total_tokens FROM tot_per_mode GROUP BY file_path
),
spans AS (
  SELECT
    flt.file_path,
    flt.mode,
    t.rank AS a,
    t.rank + flt.token_length - 1 AS b
  FROM filtered flt
  JOIN code_toks t ON t.file_path = flt.file_path AND t.mode = flt.mode AND t.pos = flt.token_start
),
merged AS (
  SELECT
    file_path,
    mode,
    a,
    b,
    MAX(b) OVER (PARTITION BY file_path, mode ORDER BY a, b ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS prev_max
  FROM spans
),
dup_per_mode AS (
  SELECT
    file_path,
    mode,
    SUM(CASE WHEN b <= COALESCE(prev_max, a - 1) THEN 0 ELSE b - MAX(COALESCE(prev_max, a - 1), a - 1) END) AS duplicated_mode
  FROM merged
  GROUP BY file_path, mode
),
dup AS (
  SELECT file_path, SUM(duplicated_mode) AS duplicated_tokens FROM dup_per_mode GROUP BY file_path
),
counts AS (
  SELECT
    file_path,
    COUNT(*) AS clone_count,
    COUNT(DISTINCT group_id) AS group_count
  FROM filtered
  GROUP BY file_path
),
file_groups AS (
  SELECT DISTINCT file_path, group_id FROM filtered
),
shared AS (
  SELECT
    a.file_path,
    COUNT(DISTINCT b.file_path) AS shared_with_files
  FROM file_groups a
  JOIN file_groups b ON b.group_id = a.group_id AND b.file_path <> a.file_path
  GROUP BY a.file_path
)
SELECT
  c.file_path,
  d.duplicated_tokens,
  t.total_tokens,
  c.clone_count,
  c.group_count,
  COALESCE(s.shared_with_files, 0) AS shared_with_files
FROM counts c
JOIN dup d ON d.file_path = c.file_path
JOIN tot t ON t.file_path = c.file_path
LEFT JOIN shared s ON s.file_path = c.file_path
ORDER BY d.duplicated_tokens DESC, c.file_path
LIMIT (SELECT row_limit FROM params);
