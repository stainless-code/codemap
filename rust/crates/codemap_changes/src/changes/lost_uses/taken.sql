WITH changed(path) AS (SELECT value FROM json_each(?)),
entries(source, module) AS MATERIALIZED (
  SELECT {ENTRY_NAME}, e.file_path
  FROM package_entries e
  WHERE e.kind = 'export' AND {ENTRY_NAME} IN (
    SELECT i.source FROM changed c CROSS JOIN imports i ON i.file_path = c.path
    WHERE i.resolved_path IS NULL
  )
),
specifiers(module, name) AS (
  SELECT COALESCE(i.resolved_path, e.module),
         IIF(s.kind = 'namespace', '*', s.imported_name)
  FROM changed c
  CROSS JOIN import_specifiers s ON s.file_path = c.path
  CROSS JOIN imports i ON i.id = s.import_id
  LEFT JOIN entries e ON i.resolved_path IS NULL AND e.source = i.source
  UNION
  SELECT i.resolved_path, '*'
  FROM changed c
  CROSS JOIN imports i ON i.file_path = c.path AND i.kind = 'require'
  UNION
  SELECT d.resolved_path, '*'
  FROM changed c CROSS JOIN dynamic_imports d ON d.file_path = c.path
)
SELECT module AS file_path, name FROM specifiers WHERE module IS NOT NULL
