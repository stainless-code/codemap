WITH params(path_prefix, row_limit) AS (
  SELECT ?, ?
),
imported AS (
  SELECT resolved_path AS path FROM imports WHERE resolved_path IS NOT NULL
  UNION
  SELECT re_export_resolved_path FROM exports WHERE re_export_resolved_path IS NOT NULL
  UNION
  SELECT resolved_path FROM dynamic_imports WHERE resolved_path IS NOT NULL
)
SELECT f.path AS file_path, f.line_count
FROM files f
CROSS JOIN params p
WHERE f.language IN ('ts', 'tsx', 'js', 'jsx', 'mts', 'cts', 'mjs', 'cjs')
  AND substr(f.path, 1, length(p.path_prefix)) = p.path_prefix
  AND f.path NOT IN (SELECT path FROM imported)
  AND f.path NOT IN (SELECT path FROM test_files)
  AND f.path NOT IN (SELECT path FROM framework_entry_files)
  AND f.path NOT IN (SELECT file_path FROM package_entries WHERE file_path IS NOT NULL)
  -- Tools read declarations, configs and dot folders, and pages load public files by URL.
  AND f.path NOT GLOB '*.d.*ts'
  AND f.path NOT GLOB '*.config.*'
  AND '/' || f.path NOT GLOB '*/.*'
  AND '/' || f.path NOT GLOB '*/public/*'
  AND f.path NOT GLOB '*.stories.*'
  AND NOT EXISTS (
    SELECT 1 FROM suppressions s
    WHERE s.file_path = f.path AND s.recipe_id = 'unused-files' AND s.line_number = 0
  )
ORDER BY f.line_count DESC, f.path
LIMIT (SELECT row_limit FROM params);
