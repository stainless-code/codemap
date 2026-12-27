-- Honors `// codemap-ignore-file unreached-files`: the file and what it imports count as reached.
WITH RECURSIVE params(path_prefix, row_limit) AS (
  SELECT ?, ?
),
unlinked AS MATERIALIZED (
  SELECT path FROM unlinked_files
),
links(from_path, to_path) AS MATERIALIZED (
  SELECT d.from_path, d.to_path
  FROM unlinked u CROSS JOIN dependencies d ON d.to_path = u.path
  UNION
  SELECT named_in, path FROM file_mentions WHERE is_note = 0
),
reached(path) AS (
  SELECT to_path FROM links WHERE from_path NOT IN (SELECT path FROM unlinked)
  UNION
  SELECT file_path FROM suppressions WHERE recipe_id = 'unreached-files' AND line_number = 0
  UNION
  SELECT l.to_path FROM reached r JOIN links l ON l.from_path = r.path
)
SELECT
  f.path AS file_path,
  f.line_count,
  (
    SELECT COUNT(*) FROM dependencies d WHERE d.to_path = f.path AND d.from_path != f.path
  ) AS unreached_importers,
  (
    SELECT m.named_in || ':' || m.line_start
    FROM file_mentions m
    WHERE m.path = f.path
    ORDER BY m.is_note, m.named_in, m.line_start
    LIMIT 1
  ) AS named_in
FROM unlinked u
CROSS JOIN files f ON f.path = u.path
CROSS JOIN params p
WHERE f.path NOT IN (SELECT path FROM reached)
  AND substr(f.path, 1, length(p.path_prefix)) = p.path_prefix
ORDER BY named_in IS NOT NULL, unreached_importers > 0, f.line_count DESC, f.path
LIMIT (SELECT row_limit FROM params)
