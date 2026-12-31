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

-- Fresh loads the routes and islands beside the file that starts it. In a workspace of
-- Deno, only the `deno.json` at the top may name Fresh.
INSERT OR IGNORE INTO temp.uncertain_files
SELECT f.path, 'possibly', 'loaded_by_framework', a.sign
FROM (
  SELECT dir, MIN(path) AS sign
  FROM (
    SELECT file_path AS path, rtrim(file_path, replace(file_path, '/', '')) AS dir
    FROM imports
    WHERE source IN ('fresh', 'fresh/dev', '@fresh/core', '@fresh/plugin-vite')
      OR source GLOB '$fresh/*'
  )
  WHERE substr(path, length(dir) + 1) GLOB 'main.*' OR substr(path, length(dir) + 1) GLOB 'dev.*'
    OR substr(path, length(dir) + 1) GLOB 'vite.config.*'
  GROUP BY dir
) a
CROSS JOIN (
  SELECT 'routes/' AS folder UNION ALL SELECT 'islands/' UNION ALL SELECT 'main.'
  UNION ALL SELECT 'dev.' UNION ALL SELECT 'client.'
) i
CROSS JOIN files f ON f.path > a.dir || i.folder AND f.path < a.dir || i.folder || '~'
WHERE f.language IN ('ts', 'tsx', 'js', 'jsx', 'mts', 'cts', 'mjs', 'cjs');

-- A test of types exports things to see whether TypeScript can name their types.
INSERT OR IGNORE INTO temp.uncertain_files
SELECT path, 'possibly', 'called_by_test_tool', NULL
FROM files
WHERE path GLOB '*.test-d.*' OR path GLOB '*.spec-d.*' OR path GLOB '*.tst.*';

-- What a test reads as a file.
CREATE TEMP TABLE IF NOT EXISTS test_data (path PRIMARY KEY);
DELETE FROM temp.test_data;
INSERT INTO temp.test_data
SELECT path FROM files
WHERE language IN ('ts', 'tsx', 'js', 'jsx', 'mts', 'cts', 'mjs', 'cjs')
  AND (
    '/' || path GLOB '*/fixtures/*' OR '/' || path GLOB '*/__fixtures__/*'
    OR '/' || path GLOB '*/__testfixtures__/*' OR '/' || path GLOB '*/test[-_]fixtures/*'
    OR '/' || path GLOB '*/testdata/*' OR '/' || path GLOB '*/test[-_]data/*'
    OR '/' || path GLOB '*/__testdata__/*' OR '/' || path GLOB '*/__mock__/*'
  );
INSERT OR IGNORE INTO temp.uncertain_files
SELECT t.path, 'possibly', 'test_data', NULL
FROM temp.test_data t
WHERE NOT EXISTS (
  SELECT 1 FROM dependencies d
  WHERE d.to_path = t.path AND d.from_path NOT IN (SELECT path FROM temp.test_data)
);
