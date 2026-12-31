-- Nuxt gives what these files export to all others by its name.
INSERT OR IGNORE INTO temp.uncertain_files
WITH apps(dir, sign) AS (
  SELECT substr(declared_in, 1, length(declared_in) - length('package.json')), declared_in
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
CREATE TEMP TABLE IF NOT EXISTS test_data (path PRIMARY KEY);
DELETE FROM temp.test_data;
INSERT INTO temp.test_data
SELECT path FROM files
WHERE language IN ('ts', 'tsx', 'js', 'jsx', 'mts', 'cts', 'mjs', 'cjs')
  AND (
    '/' || path GLOB '*/fixtures/*' OR '/' || path GLOB '*/__fixtures__/*'
    OR '/' || path GLOB '*/__testfixtures__/*' OR '/' || path GLOB '*/test[-_]fixtures/*'
    OR '/' || path GLOB '*/testdata/*' OR '/' || path GLOB '*/test[-_]data/*'
    OR '/' || path GLOB '*/__testdata__/*'
  );
INSERT OR IGNORE INTO temp.uncertain_files
SELECT t.path, 'possibly', 'test_data', NULL
FROM temp.test_data t
WHERE NOT EXISTS (
  SELECT 1 FROM dependencies d
  WHERE d.to_path = t.path AND d.from_path NOT IN (SELECT path FROM temp.test_data)
);

-- Where codemap doesn't know who starts a package, a file that nobody imports
-- says nothing about the file.
INSERT OR IGNORE INTO temp.uncertain_files
WITH packages(dir, declared_in) AS MATERIALIZED (
  SELECT substr(path, 1, length(path) - length('package.json')), path
  FROM files WHERE path = 'package.json' OR path GLOB '*/package.json'
),
-- With one MAX, SQLite takes the other column from the same row.
members(path, declared_in, depth) AS MATERIALIZED (
  SELECT f.path, p.declared_in, MAX(length(p.dir))
  FROM packages p
  CROSS JOIN files f
    ON f.path > p.dir AND f.path < iif(p.dir = '', '~', rtrim(p.dir, '/') || '0')
  WHERE f.language IN ('ts', 'tsx', 'js', 'jsx', 'mts', 'cts', 'mjs', 'cjs')
  GROUP BY f.path
),
starts(path) AS (
  SELECT path FROM framework_entry_files WHERE '/' || path NOT GLOB '*/*.config.*'
  UNION
  SELECT path FROM test_files
  UNION
  SELECT file_path FROM package_entries WHERE kind = 'export'
  UNION
  SELECT m.path
  FROM members m
  CROSS JOIN dependencies d ON d.to_path = m.path
  LEFT JOIN members o ON o.path = d.from_path
  WHERE o.declared_in IS NOT m.declared_in
),
started(declared_in) AS MATERIALIZED (
  SELECT DISTINCT m.declared_in FROM starts s CROSS JOIN members m ON m.path = s.path
)
SELECT path, 'possibly', 'package_without_start', declared_in
FROM members
WHERE declared_in NOT IN (SELECT declared_in FROM started);
