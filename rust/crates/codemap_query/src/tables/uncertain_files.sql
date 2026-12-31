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
-- Who starts a package doesn't matter for a name in a file that others import.
INSERT INTO temp.uncertain_uses
SELECT path, '*', used, why, seen_at FROM temp.uncertain_files
UNION
SELECT f.path, e.name, f.used, f.why, f.seen_at
FROM temp.uncertain_files f CROSS JOIN exports e ON e.file_path = f.path
WHERE f.why <> 'package_without_start'
UNION
SELECT f.path, e.re_export_imported_name, f.used, f.why, f.seen_at
FROM temp.uncertain_files f CROSS JOIN exports e ON e.file_path = f.path
WHERE e.is_re_export = 0 AND e.re_export_imported_name IS NOT NULL
  AND f.why <> 'package_without_start'
UNION
SELECT f.path, s.name, f.used, f.why, f.seen_at
FROM temp.uncertain_files f CROSS JOIN symbols s ON s.file_path = f.path
WHERE s.is_default_export = 1 AND f.why <> 'package_without_start';

-- Vitest, Jest and Playwright look for them in the files that a config names.
INSERT OR IGNORE INTO temp.uncertain_uses
SELECT e.file_path, e.name, 'possibly', 'called_by_test_tool', NULL
FROM exports e CROSS JOIN files f ON f.path = e.file_path
WHERE e.name IN ('setup', 'teardown', 'globalSetup', 'globalTeardown')
  AND f.language IN ('ts', 'tsx', 'js', 'jsx', 'mts', 'cts', 'mjs', 'cjs');
