WITH
targets AS MATERIALIZED (
  SELECT s.* FROM json_each(?) target CROSS JOIN symbols s ON s.id = target.value
),
wanted(name) AS MATERIALIZED (SELECT DISTINCT name FROM targets),
files_naming_the_owner(file_path) AS MATERIALIZED (
  SELECT file_path FROM targets
  UNION
  SELECT o.file_path FROM targets t CROSS JOIN "references" o ON o.name = t.parent_name
),
uses_of_constructor_parameter AS (
  SELECT r.id, r.file_path, r.line_start, r.column_start, 1 AS is_bound
  FROM targets t
  CROSS JOIN bindings b ON b.resolved_symbol_id = t.id
  CROSS JOIN "references" r ON r.id = b.reference_id
  WHERE (r.line_start, r.column_start) != (t.name_line, t.name_column_start)
),
uses_of_name AS (
  SELECT r.id, r.file_path, r.line_start, r.column_start, 0 AS is_bound
  FROM wanted CROSS JOIN "references" r ON r.name = wanted.name
  WHERE r.kind = 'member' OR r.is_shorthand = 1
),
functions_in_objects AS (
  SELECT NULL, s.file_path, s.name_line, s.name_column_start, 0
  FROM wanted CROSS JOIN symbols s ON s.name = wanted.name
  WHERE s.kind IN ('method', 'getter', 'setter') AND s.class_scope_id IS NULL
    AND s.id NOT IN (SELECT id FROM targets)
),
jsx_attributes_of_name AS (
  SELECT NULL, e.file_path, a.line, a.column_start, 0
  FROM wanted
  CROSS JOIN jsx_attributes a ON a.name = wanted.name
  CROSS JOIN jsx_elements e ON e.id = a.element_id
  WHERE ?
)
SELECT * FROM (
  SELECT * FROM uses_of_constructor_parameter
  UNION ALL SELECT * FROM uses_of_name
  UNION ALL SELECT * FROM functions_in_objects
  UNION ALL SELECT * FROM jsx_attributes_of_name
)
ORDER BY is_bound DESC,
  file_path IN (SELECT file_path FROM files_naming_the_owner) DESC,
  file_path, line_start, column_start
LIMIT {limit} OFFSET ?
