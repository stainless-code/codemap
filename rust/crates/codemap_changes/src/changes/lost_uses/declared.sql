WITH RECURSIVE taken(module, name) AS (
  SELECT value ->> 0, value ->> 1 FROM json_each(?)
),
changed(path) AS (SELECT value FROM json_each(?)),
{NAMESPACES},
whole(module) AS (
  SELECT module FROM taken WHERE name = '*'
  UNION
  SELECT n.module
  FROM taken t CROSS JOIN namespaces n ON n.file_path = t.module AND n.name = t.name
  UNION
  SELECT n.module FROM whole w CROSS JOIN namespaces n ON n.file_path = w.module
),
offers(file_path, name) AS (
  SELECT module, name FROM taken
  UNION
  SELECT r.to_file, r.to_name
  FROM taken t
  CROSS JOIN re_export_chains r ON r.from_file = t.module AND r.from_name = t.name
  UNION
  SELECT e.file_path, e.name
  FROM whole w CROSS JOIN exports e ON e.file_path = w.module
  WHERE EXISTS (
    SELECT 1 FROM changed c CROSS JOIN "references" m ON m.name = e.name AND m.file_path = c.path
  )
  UNION
  SELECT r.to_file, r.to_name
  FROM whole w CROSS JOIN re_export_chains r ON r.from_file = w.module
  WHERE EXISTS (
    SELECT 1 FROM changed c CROSS JOIN "references" m ON m.name = r.from_name AND m.file_path = c.path
  )
)
SELECT DISTINCT e.file_path, COALESCE(e.re_export_imported_name, e.name) AS name
FROM offers o
CROSS JOIN exports e ON e.file_path = o.file_path AND e.name = o.name
WHERE e.is_re_export = 0
