SELECT id.key, r.file_path, r.line_start
FROM json_each(?) id CROSS JOIN "references" r ON r.id = id.value
WHERE r.is_write = 0 AND r.taken_members IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM calls c
    WHERE c.file_path = r.file_path AND c.line_start = r.line_start
      AND c.column_start = r.column_start)
