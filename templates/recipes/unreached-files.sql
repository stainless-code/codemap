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
  UNION
  -- Python runs the package around a module first.
  SELECT u.path
  FROM reached r
  CROSS JOIN unlinked u ON u.path = rtrim(
      iif(r.path GLOB '*/__init__.py', substr(r.path, 1, length(r.path) - 12), r.path),
      replace(iif(r.path GLOB '*/__init__.py', substr(r.path, 1, length(r.path) - 12), r.path), '/', '')
    ) || '__init__.py'
  WHERE r.path GLOB '*.py'
),
-- The package of each file.
packages(manifest, folder) AS MATERIALIZED (
  SELECT path, substr(path, 1, length(path) - length('package.json'))
  FROM files WHERE '/' || path GLOB '*/package.json'
),
-- With one MAX, SQLite takes the other columns from the same row.
homes(path, manifest, folder, depth) AS MATERIALIZED (
  SELECT u.path, p.manifest, p.folder, MAX(length(p.folder))
  FROM unlinked u CROSS JOIN packages p ON substr(u.path, 1, length(p.folder)) = p.folder
  GROUP BY u.path
),
-- Something reaches these, and they are no config.
code_in_use(path) AS NOT MATERIALIZED (
  SELECT f.path FROM files f
  WHERE f.language IN ('ts', 'tsx', 'js', 'jsx', 'mts', 'cts', 'mjs', 'cjs')
    AND f.path NOT GLOB '*.config.*' AND f.path NOT GLOB '*.d.*ts'
    AND (f.has_side_effects = 1 OR EXISTS (SELECT 1 FROM exports e WHERE e.file_path = f.path))
    AND f.path NOT IN (SELECT path FROM unlinked)
),
started(manifest) AS MATERIALIZED (
  SELECT manifest FROM homes WHERE path IN (SELECT path FROM reached)
  UNION
  SELECT h.manifest
  FROM (SELECT DISTINCT manifest, folder FROM homes) h
  WHERE EXISTS (
    SELECT 1 FROM code_in_use f
    -- The paths in a folder sort between "folder/" and "folder0".
    WHERE f.path > h.folder AND f.path < iif(h.folder = '', '~', rtrim(h.folder, '/') || '0')
      AND NOT EXISTS (
        SELECT 1 FROM packages p
        WHERE length(p.folder) > length(h.folder) AND substr(f.path, 1, length(p.folder)) = p.folder
      )
  )
),
-- Files that something else may load, and what they load.
doubtful(path, used, why, seen_at) AS (
  SELECT c.file_path, c.used, c.why, c.seen_at
  FROM uncertain_uses c
  WHERE c.name = '*' AND c.file_path IN (SELECT path FROM unlinked)
  UNION
  -- Codemap doesn't know who starts the package, so this says nothing about the file.
  -- If it knows no start at all, the list is still the best that there is.
  SELECT path, 'possibly', 'package_without_start', manifest
  FROM homes
  WHERE manifest NOT IN (SELECT manifest FROM started) AND path NOT GLOB '*.py'
    AND (EXISTS (SELECT 1 FROM started) OR EXISTS (SELECT 1 FROM code_in_use))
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
    ROW_NUMBER() OVER (PARTITION BY path ORDER BY why = 'package_without_start', seen_at IS NULL, seen_at, used DESC, why) AS position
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
