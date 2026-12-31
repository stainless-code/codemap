-- `.save`, where it leads to nothing that codemap knows.
SELECT DISTINCT r.file_path, r.line_start
FROM json_each(?1) wanted
CROSS JOIN "references" r ON r.file_path = wanted.value
WHERE r.name = ?2 AND r.kind = 'member' AND r.is_write = 0
  AND NOT EXISTS (
    SELECT 1 FROM bindings b WHERE b.reference_id = r.id AND b.resolved_symbol_id IS NOT NULL)
  AND NOT EXISTS (
    SELECT 1 FROM calls c
    WHERE c.file_path = r.file_path AND c.line_start = r.line_start
      AND c.column_start = r.column_start
      AND (c.callee_resolution_kind = 'library' OR c.callee_symbol_id IS NOT NULL))
  -- Another class of the file has one of its own.
  AND NOT EXISTS (
    SELECT 1 FROM symbols s
    WHERE s.file_path = r.file_path AND s.name = r.name AND s.parent_name IS NOT NULL)
ORDER BY r.file_path, r.line_start
