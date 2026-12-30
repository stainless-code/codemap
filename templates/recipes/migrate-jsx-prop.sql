WITH params(old_name, new_name, in_file, component_name) AS (
  SELECT ?, ?, ?, ?
)
SELECT
  e.file_path,
  a.line AS line_start,
  a.line AS line_end,
  a.name AS before_pattern,
  p.new_name AS after_pattern,
  'jsx_attribute' AS location_kind,
  0 AS chain_depth,
  a.column_start
FROM jsx_attributes a
JOIN jsx_elements e ON e.id = a.element_id
JOIN params p ON a.name = p.old_name
WHERE a.value_kind != 'spread'
  AND (COALESCE(p.in_file, '') = '' OR instr(e.file_path || '/', rtrim(p.in_file, '/') || '/') = 1)
  AND (p.component_name IS NULL OR e.component_name = p.component_name)
  -- An element can't carry the same attribute twice.
  AND NOT EXISTS (
    SELECT 1
    FROM jsx_attributes o
    WHERE o.element_id = a.element_id AND o.name = p.new_name
  )
ORDER BY e.file_path, a.line, a.column_start;
