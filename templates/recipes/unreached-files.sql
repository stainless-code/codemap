-- Honors `// codemap-ignore-file unreached-files`: the file and what it imports count as reached.
WITH RECURSIVE params(path_prefix, row_limit, include_uncertain) AS (
  SELECT ?, ?, ?
),
unlinked AS MATERIALIZED (
  SELECT path FROM unlinked_files
),
-- What leads to a file that no entry file reaches. All that is in use is the one
-- place ''. A string in code only has the path.
links(from_path, to_path, is_string, place) AS MATERIALIZED (
  SELECT iif(f.path IS NULL, '', l.from_path), l.to_path, l.is_string, l.place
  FROM (
    SELECT d.from_path, d.to_path, 0 AS is_string, NULL AS place
    FROM unlinked u CROSS JOIN dependencies d ON d.to_path = u.path
    UNION ALL
    SELECT named_in, path, is_string, named_in || ':' || line_start
    FROM file_mentions
    WHERE is_note = 0
  ) l
  LEFT JOIN unlinked f ON f.path = l.from_path
),
-- From what is in use to what it loads, and from files that something else may
-- load to what they load. SQLite expands a CTE again for each place that names it,
-- so this is one walk.
walk(path, used, why, seen_at) AS (
  SELECT '', 'yes', NULL, NULL
  UNION
  SELECT file_path, 'yes', NULL, NULL
  FROM suppressions WHERE recipe_id = 'unreached-files' AND line_number = 0
  UNION
  SELECT file_path, used, why, seen_at FROM uncertain_uses WHERE name = '*'
  UNION
  SELECT l.to_path,
    iif(l.is_string = 1, 'possibly', w.used),
    iif(l.is_string = 1, 'named_in_text', w.why),
    iif(l.is_string = 1, l.place, w.seen_at)
  FROM walk w CROSS JOIN links l ON l.from_path = w.path
  WHERE l.is_string = 0 OR w.used = 'yes'
  UNION
  -- Python runs the package around a module first.
  SELECT rtrim(
      iif(path GLOB '*/__init__.py', substr(path, 1, length(path) - 12), path),
      replace(iif(path GLOB '*/__init__.py', substr(path, 1, length(path) - 12), path), '/', '')
    ) || '__init__.py', used, why, seen_at
  FROM walk
  WHERE path GLOB '*.py' AND used != 'yes'
),
known AS MATERIALIZED (
  SELECT path, used, why, seen_at,
    ROW_NUMBER() OVER (
      PARTITION BY path ORDER BY used != 'yes', seen_at IS NULL, seen_at, used DESC, why
    ) AS position
  FROM walk
),
names AS (
  SELECT
    path,
    named_in || ':' || line_start AS place,
    ROW_NUMBER() OVER (PARTITION BY path ORDER BY is_note, named_in, line_start) AS position
  FROM file_mentions
)
SELECT
  f.path AS file_path,
  f.line_count,
  ifnull(k.used, 'no') AS used,
  ifnull(k.why, 'no_use_found') AS why,
  k.seen_at,
  (
    SELECT COUNT(*) FROM dependencies d WHERE d.to_path = f.path AND d.from_path != f.path
  ) AS unreached_importers,
  n.place AS named_in
FROM unlinked u
CROSS JOIN files f ON f.path = u.path
CROSS JOIN params p
LEFT JOIN known k ON k.path = f.path AND k.position = 1
LEFT JOIN names n ON n.path = f.path AND n.position = 1
WHERE ifnull(k.used, 'no') != 'yes'
  AND substr(f.path, 1, length(p.path_prefix)) = p.path_prefix
  AND (p.include_uncertain = 1 OR k.path IS NULL)
ORDER BY k.path IS NOT NULL, named_in IS NOT NULL, unreached_importers > 0, f.line_count DESC, f.path
LIMIT (SELECT row_limit FROM params)
