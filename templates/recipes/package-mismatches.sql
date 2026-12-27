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
-- The first package.json entry that needs each package as a peer.
needed_as_peer AS MATERIALIZED (
  SELECT d.declared_in, p.value AS package, MIN(d.package) AS needed_by
  FROM declared_packages d
  CROSS JOIN json_each(d.required_peers) p
  WHERE d.package != p.value
  GROUP BY d.declared_in, p.value
),
unknown_peers AS MATERIALIZED (
  SELECT declared_in, MIN(package) AS first_package, MAX(package) AS last_package
  FROM declared_packages
  WHERE required_peers IS NULL
  GROUP BY declared_in
),
uses(package, file_path, line_number, kind) AS (
  SELECT d.package, i.file_path, i.line_number, 'import'
  FROM (SELECT DISTINCT package, imported_as FROM declared) d
  JOIN importers i ON i.package = d.imported_as
  UNION ALL
  SELECT package, file_path, line_number, iif(is_possible, 'possible mention', 'mention')
  FROM package_mentions
),
-- With one MIN or MAX, SQLite takes the other columns from the same row.
counted AS MATERIALIZED (
  SELECT u.*, d.declared_in AS counts_for, MAX(length(d.folder))
  FROM uses u
  LEFT JOIN declared d
    ON d.package = u.package AND substr(u.file_path, 1, length(d.folder)) = d.folder
  GROUP BY u.package, u.file_path, u.kind
),
first_uses AS MATERIALIZED (
  SELECT package, counts_for, kind, file_path, line_number, COUNT(*) AS files,
    MIN((file_path IS NOT counts_for) || file_path)
  FROM counted
  GROUP BY package, counts_for, kind
),
-- How close each use is to the package.json that declares the package.
places AS (
  SELECT d.declared_in, d.package, d.kinds, d.is_not_installed,
    c.file_path, c.line_number, iif(c.kind = 'import', c.files, 0) AS import_files,
    CASE
      WHEN c.package IS NULL THEN 'none'
      WHEN c.kind = 'import' AND c.counts_for IS NULL THEN '1 undeclared import'
      WHEN c.kind = 'import' AND c.counts_for = d.declared_in THEN '0 import'
      WHEN c.kind = 'import' THEN '4 elsewhere'
      WHEN c.counts_for != d.declared_in THEN '5 elsewhere'
      WHEN c.kind = 'mention' THEN '2 mention'
      ELSE '3 possible mention'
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
      AND (d.package = i.package OR i.is_type_only = 1 OR i.package = 'bun')
      AND substr(i.file_path, 1, length(d.folder)) = d.folder
  )
),
explained AS (
  SELECT c.*, n.needed_by,
    CASE
      WHEN place = '1 undeclared import' THEN 'imported where it is not declared'
      WHEN place = '2 mention' THEN 'named in a script or config file'
      WHEN n.needed_by IS NOT NULL THEN 'required peer of ' || n.needed_by
      WHEN place = '3 possible mention' THEN 'possible mention'
      WHEN place != '4 elsewhere' AND is_not_installed = 1 THEN 'not installed, so its commands are not known'
      WHEN place = 'none' THEN 'no mention found'
      ELSE 'used only below another package.json that declares it'
    END AS evidence,
    CASE
      WHEN place = '1 undeclared import' THEN 5
      WHEN place = '2 mention' THEN 6
      WHEN n.needed_by IS NOT NULL THEN 7
      WHEN place = '3 possible mention' THEN 4
      WHEN place != '4 elsewhere' AND is_not_installed = 1 THEN 3
      ELSE place != 'none'
    END AS rank,
    -- A package can't be a peer of itself.
    u.first_package != c.package OR u.last_package != c.package AS has_unknown_peers
  FROM closest c
  LEFT JOIN needed_as_peer n ON n.declared_in = c.declared_in AND n.package = c.package
  LEFT JOIN unknown_peers u ON u.declared_in = c.declared_in
  WHERE position = 1 AND place != '0 import'
),
findings(file_path, package, finding, declared_as, evidence, found_at, import_files, rank) AS (
  SELECT declared_in, package, 'not imported', kinds,
    evidence || iif(rank < 5 AND has_unknown_peers, '; peers not checked', ''),
    iif(rank = 7, NULL, file_path || ifnull(':' || line_number, '')),
    ifnull(all_import_files, 0),
    rank
  FROM explained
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
  AND (p.include_known_uses = 1 OR f.rank < 5)
ORDER BY f.rank, f.file_path, f.package
LIMIT (SELECT row_limit FROM params)
