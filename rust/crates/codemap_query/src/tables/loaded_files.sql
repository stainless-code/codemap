-- Nuxt gives what these files export to all others by its name.
INSERT OR IGNORE INTO temp.uncertain_files
WITH apps(dir, sign) AS (
  SELECT rtrim(declared_in, replace(declared_in, '/', '')), declared_in
  FROM declared_packages WHERE package = 'nuxt'
  UNION ALL
  SELECT rtrim(path, replace(path, '/', '')), path
  FROM files WHERE path GLOB 'nuxt.config.*' OR path GLOB '*/nuxt.config.*'
),
-- Its config often names folders below these.
folders(folder) AS (
  VALUES ('components/'), ('composables/'), ('types/'), ('utils/')
),
roots(folder, sign) AS (
  SELECT a.dir || i.dir || f.folder, MIN(a.sign)
  FROM apps a CROSS JOIN (SELECT '' AS dir UNION ALL SELECT 'app/' UNION ALL SELECT 'shared/') i
  CROSS JOIN folders f
  GROUP BY 1
)
SELECT f.path, 'possibly', 'loaded_by_framework', r.sign
FROM roots r
-- The paths in a folder sort between "folder/" and "folder0".
CROSS JOIN files f ON f.path > r.folder AND f.path < rtrim(r.folder, '/') || '0'
WHERE f.language IN ('ts', 'tsx', 'js', 'jsx', 'mts', 'cts', 'mjs', 'cjs');

-- A test of types exports things to see whether TypeScript can name their types.
INSERT OR IGNORE INTO temp.uncertain_files
SELECT path, 'possibly', 'called_by_test_tool', NULL
FROM files
WHERE path GLOB '*.test-d.*' OR path GLOB '*.spec-d.*' OR path GLOB '*.tst.*';

-- What a test reads as a file.
INSERT OR IGNORE INTO temp.uncertain_files
SELECT f.path, 'possibly', 'test_data', NULL
FROM test_data_files t CROSS JOIN files f ON f.path = t.path
WHERE f.language IN ('ts', 'tsx', 'js', 'jsx', 'mts', 'cts', 'mjs', 'cjs', 'python');
