-- What a broken file says is only a part of it.
INSERT OR IGNORE INTO temp.uncertain_files
SELECT e.file_path, 'unknown', 'syntax_error', e.file_path || ':' || MIN(e.line)
FROM parse_errors e CROSS JOIN files f ON f.path = e.file_path
WHERE f.language IN ('ts', 'tsx', 'js', 'jsx', 'mts', 'cts', 'mjs', 'cjs')
GROUP BY e.file_path;

-- A script that nobody imports, and that does something when it runs. With
-- exports it's a module that nobody uses.
INSERT OR IGNORE INTO temp.uncertain_files
SELECT f.path, 'possibly', 'does_something_itself', NULL
FROM files f
WHERE f.has_side_effects = 1
  AND f.language IN ('ts', 'tsx', 'js', 'jsx', 'mts', 'cts', 'mjs', 'cjs')
  AND NOT EXISTS (SELECT 1 FROM exports e WHERE e.file_path = f.path)
  AND NOT EXISTS (SELECT 1 FROM dependencies d WHERE d.to_path = f.path);

-- What may load a file may use all that it has. The name '*' is the file itself.
INSERT INTO temp.uncertain_uses
SELECT path, '*', used, why, seen_at FROM temp.uncertain_files
UNION
SELECT f.path, e.name, f.used, f.why, f.seen_at
FROM temp.uncertain_files f CROSS JOIN exports e ON e.file_path = f.path
UNION
SELECT f.path, e.re_export_imported_name, f.used, f.why, f.seen_at
FROM temp.uncertain_files f CROSS JOIN exports e ON e.file_path = f.path
WHERE e.is_re_export = 0 AND e.re_export_imported_name IS NOT NULL
UNION
SELECT f.path, s.name, f.used, f.why, f.seen_at
FROM temp.uncertain_files f CROSS JOIN symbols s ON s.file_path = f.path
WHERE s.is_default_export = 1;

-- Vitest, Jest and Playwright look for them in the files that a config names.
INSERT OR IGNORE INTO temp.uncertain_uses
SELECT e.file_path, e.name, 'possibly', 'called_by_test_tool', NULL
FROM exports e CROSS JOIN files f ON f.path = e.file_path
WHERE e.name IN ('setup', 'teardown', 'globalSetup', 'globalTeardown')
  AND f.language IN ('ts', 'tsx', 'js', 'jsx', 'mts', 'cts', 'mjs', 'cjs');

-- Kysely, Knex and Umzug run them from each file of such a folder. If nobody imports the
-- file, that says enough, but a test can import one of the two.
INSERT OR IGNORE INTO temp.uncertain_uses
SELECT e.file_path, e.name, 'possibly', 'loaded_by_computed_name', NULL
FROM exports e CROSS JOIN files f ON f.path = e.file_path
WHERE e.name IN ('up', 'down') AND '/' || e.file_path GLOB '*[/_-]migrations/*'
  AND EXISTS (
    SELECT 1 FROM dependencies d CROSS JOIN test_files t ON t.path = d.from_path
    WHERE d.to_path = e.file_path
  )
  AND f.language IN ('ts', 'tsx', 'js', 'jsx', 'mts', 'cts', 'mjs', 'cjs');

-- A package that others install begins in a file that nothing in the project is. So
-- nobody can tell which of its exports it offers, nor which of its files (`*`) it
-- needs. For its other entries that doesn't matter as much: nobody imports the source
-- of one, and that is a reason of its own.
INSERT OR IGNORE INTO temp.uncertain_uses
WITH packages(folder, declared_in, is_open) AS (
  SELECT rtrim(declared_in, replace(declared_in, '/', '')), declared_in,
    MAX(subpath = '.' AND file_path IS NULL AND is_private = 0)
  FROM package_entries GROUP BY declared_in
),
in_open_packages(path, declared_in) AS MATERIALIZED (
  SELECT f.path, p.declared_in
  FROM packages p
  CROSS JOIN files f ON substr(f.path, 1, length(p.folder)) = p.folder
  WHERE p.is_open = 1
    AND f.language IN ('ts', 'tsx', 'js', 'jsx', 'mts', 'cts', 'mjs', 'cjs')
    AND NOT EXISTS (
      SELECT 1 FROM packages o
      WHERE length(o.folder) > length(p.folder)
        AND substr(f.path, 1, length(o.folder)) = o.folder
    )
)
SELECT DISTINCT e.file_path, e.name, 'unknown', 'called_from_outside', f.declared_in
FROM in_open_packages f CROSS JOIN exports e ON e.file_path = f.path
UNION
SELECT path, '*', 'unknown', 'called_from_outside', declared_in FROM in_open_packages;

-- One that names no entry, because another tool builds it: Angular, Bazel. Then these
-- files are the likely ones, and what they pass on has a reason of its own.
INSERT OR IGNORE INTO temp.uncertain_uses
SELECT e.file_path, e.name, 'possibly', 'called_from_outside', p.declared_in
FROM (
  SELECT rtrim(declared_in, replace(declared_in, '/', '')) AS folder, declared_in
  FROM package_entries
  GROUP BY declared_in
  HAVING COUNT(*) = 1 AND MAX(is_private) = 0
) p
CROSS JOIN (SELECT '' AS dir UNION ALL SELECT 'src/') d
CROSS JOIN (
  SELECT 'index' AS name UNION ALL SELECT 'main' UNION ALL SELECT 'mod'
  UNION ALL SELECT 'public-api' UNION ALL SELECT 'public_api'
) n
CROSS JOIN (SELECT '.ts' AS ending UNION ALL SELECT '.tsx' UNION ALL SELECT '.js' UNION ALL SELECT '.mjs') x
CROSS JOIN exports e ON e.file_path = p.folder || d.dir || n.name || x.ending;
