SELECT r.id AS object_id, m.id, m.name, m.line_start, m.column_start
FROM json_each(?) object
CROSS JOIN "references" r ON r.id = json_extract(object.value, '$[0]')
CROSS JOIN "references" m ON m.id = (
  SELECT n.id FROM "references" n
  WHERE n.file_path = r.file_path
    AND n.line_start >= r.line_start
    AND (n.line_start, n.column_start) > (r.line_start, r.column_start)
  ORDER BY n.line_start, n.column_start
  LIMIT 1
) AND m.kind = 'member'
WHERE m.line_start = r.line_start
    AND m.column_start = r.column_end + 1 + m.is_optional_member
  OR EXISTS (
    SELECT 1 FROM calls c
    WHERE c.file_path = m.file_path AND c.line_start = m.line_start
      AND c.column_start = m.column_start
      AND c.callee_name = json_extract(object.value, '$[1]') || '.' || m.name
  )
