-- Declared packages without an import, and imported packages without a
-- declaration. A use counts for the nearest package.json above it that declares
-- the package, and for every one that declares it when none above it does.
WITH params(path_prefix, finding, include_known_uses, row_limit) AS (
  SELECT ?, ?, ?, ?
),
manifests AS MATERIALIZED (
  SELECT declared_in AS path,
    substr(declared_in, 1, length(declared_in) - length('package.json')) AS folder,
    package_name
  FROM package_entries
  WHERE kind = 'package'
),
declared AS MATERIALIZED (
  SELECT d.declared_in, m.folder, d.package, d.imported_as,
    (
      SELECT group_concat(kind, ', ')
      FROM (
        SELECT kind FROM declared_packages k
        WHERE k.declared_in = d.declared_in AND k.package = d.package
        ORDER BY kind
      )
    ) AS kinds,
    MAX(d.commands IS NULL) AS is_not_installed
  FROM declared_packages d
  JOIN manifests m ON m.path = d.declared_in
  WHERE d.version NOT GLOB 'workspace:*'
    AND d.package NOT IN (SELECT package_name FROM manifests WHERE package_name IS NOT NULL)
  GROUP BY d.declared_in, d.package
),
importers AS MATERIALIZED (
  SELECT package, file_path, MIN(line_number) AS line_number,
    MIN(is_type_only) AS is_type_only, MAX(is_resolved) AS is_resolved
  FROM package_imports
  WHERE package NOT IN (SELECT package_name FROM manifests WHERE package_name IS NOT NULL)
  GROUP BY package, file_path
),
uses(package, file_path, line_number, is_import) AS (
  SELECT d.package, i.file_path, i.line_number, 1
  FROM (SELECT DISTINCT package, imported_as FROM declared) d
  JOIN importers i ON i.package = d.imported_as
  UNION ALL
  SELECT package, file_path, line_number, 0
  FROM package_mentions
),
-- With one MIN or MAX, SQLite takes the other columns from the same row.
counted AS MATERIALIZED (
  SELECT u.*, d.declared_in AS counts_for, MAX(length(d.folder))
  FROM uses u
  LEFT JOIN declared d
    ON d.package = u.package AND substr(u.file_path, 1, length(d.folder)) = d.folder
  GROUP BY u.package, u.file_path, u.is_import
),
first_uses AS MATERIALIZED (
  SELECT package, counts_for, is_import, file_path, line_number, COUNT(*) AS files,
    MIN((file_path IS NOT counts_for) || file_path)
  FROM counted
  GROUP BY package, counts_for, is_import
),
-- How close each use is to the package.json that declares the package.
places AS (
  SELECT d.declared_in, d.package, d.kinds, d.is_not_installed,
    c.file_path, c.line_number, c.is_import * c.files AS import_files,
    CASE
      WHEN c.package IS NULL THEN 'none'
      WHEN c.counts_for IS NULL THEN iif(c.is_import, '1 undeclared import', '2 mention')
      WHEN c.counts_for = d.declared_in THEN iif(c.is_import, '0 import', '2 mention')
      ELSE iif(c.is_import, '3 elsewhere', '4 elsewhere')
    END AS place
  FROM declared d
  LEFT JOIN first_uses c ON c.package = d.package
),
closest AS (
  SELECT *,
    SUM(import_files) OVER (PARTITION BY declared_in, package) AS all_import_files,
    ROW_NUMBER() OVER (
      PARTITION BY declared_in, package
      ORDER BY place, file_path = declared_in DESC, file_path
    ) AS position
  FROM places
),
undeclared AS MATERIALIZED (
  SELECT i.*,
    (
      SELECT m.path
      FROM manifests m
      WHERE substr(i.file_path, 1, length(m.folder)) = m.folder
      ORDER BY length(m.folder) DESC
      LIMIT 1
    ) AS manifest,
    EXISTS (
      SELECT 1 FROM declared d
      WHERE d.imported_as = i.package
        AND substr(i.file_path, 1, length(d.folder)) = d.folder
    ) AS has_types
  FROM importers i
  WHERE i.package != 'node' AND NOT EXISTS (
    SELECT 1 FROM declared d
    WHERE d.imported_as = i.package
      AND (d.package = i.package OR i.is_type_only = 1)
      AND substr(i.file_path, 1, length(d.folder)) = d.folder
  )
),
findings(file_path, package, finding, declared_as, evidence, found_at, import_files, rank) AS (
  SELECT declared_in, package, 'not imported', kinds,
    CASE
      WHEN place = '1 undeclared import' THEN 'imported where it is not declared'
      WHEN place = '2 mention' THEN 'named in a script or config file'
      WHEN place != '3 elsewhere' AND is_not_installed = 1 THEN 'not installed, so its commands are not known'
      WHEN place = 'none' THEN 'no mention found'
      ELSE 'used only below another package.json that declares it'
    END,
    file_path || ifnull(':' || line_number, ''),
    ifnull(all_import_files, 0),
    CASE
      WHEN place = '1 undeclared import' THEN 4
      WHEN place = '2 mention' THEN 5
      WHEN place != '3 elsewhere' AND is_not_installed = 1 THEN 3
      ELSE place != 'none'
    END
  FROM closest
  WHERE position = 1 AND place != '0 import'
  UNION ALL
  SELECT manifest, package, 'not declared', NULL,
    CASE
      WHEN MAX(has_types) = 1 THEN 'only its types are declared'
      WHEN MAX(is_resolved) = 1 THEN 'found in node_modules'
      WHEN MAX(is_resolved) = 0 THEN 'the import does not resolve'
      ELSE 'only re-exported, not looked up'
    END,
    MIN(file_path) || ':' || line_number, COUNT(*), 2
  FROM undeclared
  WHERE manifest IS NOT NULL
  GROUP BY manifest, package
)
SELECT f.file_path, f.package, f.finding, f.declared_as, f.evidence, f.found_at, f.import_files
FROM findings f
CROSS JOIN params p
WHERE substr(f.file_path, 1, length(p.path_prefix)) = p.path_prefix
  AND (p.finding = '' OR f.finding = p.finding)
  AND (p.include_known_uses = 1 OR f.rank < 4)
ORDER BY f.rank, f.file_path, f.package
LIMIT (SELECT row_limit FROM params)
