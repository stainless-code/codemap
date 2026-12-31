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
  -- A script of Python that the documentation tells people to run.
  SELECT path, 'possibly', 'named_in_text', named_in || ':' || line_start
  FROM file_mentions WHERE is_note = 1 AND path GLOB '*.py'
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
  WHERE path GLOB '*.py'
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
),
-- The folder of each package. Without a name, it stands for the whole project.
packages(manifest, folder) AS MATERIALIZED (
  SELECT path, substr(path, 1, length(path) - length('package.json'))
  FROM files WHERE '/' || path GLOB '*/package.json'
  UNION ALL
  SELECT '', ''
),
-- Those with code that is in use and no config.
started(manifest) AS MATERIALIZED (
  SELECT h.manifest FROM packages h
  WHERE EXISTS (
    SELECT 1 FROM files f
    -- The paths in a folder sort between "folder/" and "folder0".
    WHERE f.path > h.folder AND f.path < iif(h.folder = '', '~', rtrim(h.folder, '/') || '0')
      AND f.language IN ('ts', 'tsx', 'js', 'jsx', 'mts', 'cts', 'mjs', 'cjs')
      AND f.path NOT GLOB '*.config.*' AND f.path NOT GLOB '*.d.*ts'
      AND (f.has_side_effects = 1 OR EXISTS (SELECT 1 FROM exports e WHERE e.file_path = f.path))
      AND f.path NOT IN (SELECT path FROM unlinked)
      AND (h.manifest = '' OR NOT EXISTS (
        SELECT 1 FROM packages p
        WHERE length(p.folder) > length(h.folder) AND substr(f.path, 1, length(p.folder)) = p.folder
      ))
  )
),
-- And all files in Python, because one that is in use says something about its folder.
found AS MATERIALIZED (
  SELECT f.path, iif(u.path IS NULL, 'yes', k.used) AS used, k.why, k.seen_at, (
      SELECT p.manifest FROM packages p
      WHERE p.manifest != '' AND substr(f.path, 1, length(p.folder)) = p.folder
      ORDER BY length(p.folder) DESC
      LIMIT 1
    ) AS manifest,
    s.manifests AS started,
    iif(f.language = 'python', rtrim(f.path, replace(f.path, '/', '')), NULL) AS python_folder
  FROM files f
  LEFT JOIN unlinked u ON u.path = f.path
  CROSS JOIN (SELECT json_group_array(manifest) AS manifests FROM started) s
  LEFT JOIN known k ON k.path = u.path AND k.position = 1
  WHERE u.path IS NOT NULL OR f.language = 'python'
),
-- Codemap doesn't know who starts such a package, so this says nothing about the
-- file. If it knows no start at all, the list is still the best that there is.
judged AS MATERIALIZED (
  SELECT path, manifest,
    ifnull(used, iif(is_without_start, 'possibly', 'no')) AS used,
    ifnull(why, iif(is_without_start, 'package_without_start', 'no_use_found')) AS why,
    iif(used IS NULL AND is_without_start, manifest, seen_at) AS seen_at
  FROM (
    SELECT *,
      iif(
        python_folder IS NOT NULL,
        -- Without a module that is imported, or one of a package that is in use, a file
        -- nobody imports is a script, a config or a plugin, and whoever loads it knows
        -- its path.
        NOT MAX(
          used IS 'yes' AND python_folder IS NOT NULL AND (
            EXISTS (SELECT 1 FROM dependencies d WHERE d.to_path = path)
            OR path NOT GLOB '*__init__.py' AND EXISTS (
              SELECT 1 FROM files p WHERE p.path = python_folder || '__init__.py'
            )
          )
        ) OVER (PARTITION BY python_folder),
        manifest IS NOT NULL AND manifest NOT IN (SELECT value FROM json_each(started))
          AND NOT MAX(used IS 'yes' AND python_folder IS NULL) OVER (PARTITION BY manifest)
          AND (MAX(used IS 'yes' AND python_folder IS NULL) OVER () OR started != '[]')
      ) AS is_without_start
    FROM found
  )
)
SELECT
  f.path AS file_path,
  f.line_count,
  j.used,
  j.why,
  j.seen_at,
  (
    SELECT COUNT(*) FROM dependencies d WHERE d.to_path = f.path AND d.from_path != f.path
  ) AS unreached_importers,
  n.place AS named_in
FROM judged j
CROSS JOIN files f ON f.path = j.path
CROSS JOIN params p
LEFT JOIN names n ON n.path = f.path AND n.position = 1
WHERE j.used != 'yes'
  -- Of Go, nobody has compared this list yet.
  AND f.path NOT GLOB '*.go'
  AND substr(f.path, 1, length(p.path_prefix)) = p.path_prefix
  AND (p.include_uncertain = 1 OR j.used = 'no')
ORDER BY j.used != 'no', named_in IS NOT NULL, unreached_importers > 0, f.line_count DESC, f.path
LIMIT (SELECT row_limit FROM params)
