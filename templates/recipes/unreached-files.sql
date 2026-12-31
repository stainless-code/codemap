-- Honors `// codemap-ignore-file unreached-files`: the file and what it imports count as reached.
WITH RECURSIVE params(path_prefix, row_limit, include_uncertain) AS (
  SELECT ?, ?, ?
),
unlinked AS MATERIALIZED (
  SELECT path FROM unlinked_files
),
links(from_path, to_path) AS MATERIALIZED (
  SELECT d.from_path, d.to_path
  FROM unlinked u CROSS JOIN dependencies d ON d.to_path = u.path
  UNION
  SELECT named_in, path FROM file_mentions WHERE is_note = 0 AND is_string = 0
),
reached(path) AS (
  SELECT to_path FROM links WHERE from_path NOT IN (SELECT path FROM unlinked)
  UNION
  SELECT file_path FROM suppressions WHERE recipe_id = 'unreached-files' AND line_number = 0
  UNION
  SELECT l.to_path FROM reached r JOIN links l ON l.from_path = r.path
),
-- Files that something else may load, and what they load.
doubtful(path, used, why, seen_at) AS (
  SELECT c.file_path, c.used, c.why, c.seen_at
  FROM uncertain_uses c
  WHERE c.name = '*' AND c.file_path IN (SELECT path FROM unlinked)
  UNION
  -- Code that is in use has its path in a string.
  SELECT m.path, 'possibly', 'named_in_text', m.named_in || ':' || m.line_start
  FROM file_mentions m
  WHERE m.is_string = 1 AND m.is_note = 0
    AND (m.named_in NOT IN (SELECT path FROM unlinked) OR m.named_in IN (SELECT path FROM reached))
  UNION
  SELECT l.to_path, d.used, d.why, d.seen_at FROM doubtful d CROSS JOIN links l ON l.from_path = d.path
  UNION
  -- Python runs the package around a module first.
  SELECT u.path, d.used, d.why, d.seen_at
  FROM doubtful d
  CROSS JOIN unlinked u ON u.path = rtrim(
      iif(d.path GLOB '*/__init__.py', substr(d.path, 1, length(d.path) - 12), d.path),
      replace(iif(d.path GLOB '*/__init__.py', substr(d.path, 1, length(d.path) - 12), d.path), '/', '')
    ) || '__init__.py'
  WHERE d.path GLOB '*.py'
),
doubts AS MATERIALIZED (
  SELECT path, used, why, seen_at,
    ROW_NUMBER() OVER (PARTITION BY path ORDER BY seen_at IS NULL, seen_at, used DESC, why) AS position
  FROM doubtful
),
names AS (
  SELECT
    path,
    named_in || ':' || line_start AS place,
    ROW_NUMBER() OVER (PARTITION BY path ORDER BY is_note, named_in, line_start) AS position
  FROM file_mentions
  WHERE path NOT IN (SELECT path FROM reached)
)
SELECT
  f.path AS file_path,
  f.line_count,
  ifnull(d.used, 'no') AS used,
  ifnull(d.why, 'no_use_found') AS why,
  d.seen_at,
  (
    SELECT COUNT(*) FROM dependencies d WHERE d.to_path = f.path AND d.from_path != f.path
  ) AS unreached_importers,
  n.place AS named_in
FROM unlinked u
CROSS JOIN files f ON f.path = u.path
CROSS JOIN params p
LEFT JOIN names n ON n.path = f.path AND n.position = 1
LEFT JOIN doubts d ON d.path = f.path AND d.position = 1
WHERE f.path NOT IN (SELECT path FROM reached)
  AND substr(f.path, 1, length(p.path_prefix)) = p.path_prefix
  AND (p.include_uncertain = 1 OR d.path IS NULL)
ORDER BY d.path IS NOT NULL, named_in IS NOT NULL, unreached_importers > 0, f.line_count DESC, f.path
LIMIT (SELECT row_limit FROM params)
