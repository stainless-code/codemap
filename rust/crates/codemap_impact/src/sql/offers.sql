WITH RECURSIVE wanted(id) AS (SELECT value FROM json_each(?)),
offers(id, name, file_path) AS MATERIALIZED (
  SELECT s.id, e.name, s.file_path
  FROM wanted
  CROSS JOIN symbols s ON s.id = wanted.id AND s.is_exported = 1
  CROSS JOIN exports e ON e.file_path = s.file_path AND e.is_re_export = 0
    AND COALESCE(e.re_export_imported_name, e.name) = s.name
  UNION
  SELECT s.id, r.from_name, r.from_file
  FROM wanted
  CROSS JOIN symbols s ON s.id = wanted.id AND s.is_exported = 1
  CROSS JOIN re_export_chains r ON r.to_file = s.file_path
    AND (r.to_name = s.name OR s.is_default_export AND r.to_name = 'default')
)
