own_namespaces(file_path, name, local_name, module) AS (
  SELECT file_path, name, name, re_export_resolved_path
  FROM exports
  WHERE is_re_export = 1 AND re_export_imported_name IS NULL AND name != '*'
  UNION
  SELECT e.file_path, e.name, s.local_name, i.resolved_path
  FROM import_specifiers s
  CROSS JOIN imports i ON i.id = s.import_id AND i.resolved_path IS NOT NULL
  CROSS JOIN exports e ON e.file_path = s.file_path AND e.is_re_export = 0
    AND COALESCE(e.re_export_imported_name, e.name) = s.local_name
  WHERE s.kind = 'namespace'
),
namespaces(file_path, name, module) AS MATERIALIZED (
  SELECT file_path, name, module FROM own_namespaces
  UNION
  SELECT r.from_file, r.from_name, n.module
  FROM own_namespaces n
  CROSS JOIN re_export_chains r ON r.to_file = n.file_path
    AND r.to_name IN (n.name, n.local_name)
  UNION
  SELECT from_file, from_name, to_file
  FROM re_export_chains
  WHERE to_name = '*' AND from_name != '*'
)
