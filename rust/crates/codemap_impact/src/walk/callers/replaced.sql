-- Calls `store.save()` where some file writes to `store.save`, or gives `store`
-- to `Object.assign`.
SELECT c.id
FROM json_each(?) wanted
CROSS JOIN calls c ON c.id = wanted.value
CROSS JOIN "references" o ON o.file_path = c.file_path AND o.line_start = c.line_start
  AND o.column_end IN (c.column_start - 1, c.column_start - 2)
CROSS JOIN bindings b ON b.reference_id = o.id
CROSS JOIN symbols object ON object.id = b.resolved_symbol_id
  AND object.kind IN ('const', 'let', 'var')
WHERE EXISTS (
  SELECT 1
  FROM bindings used
  CROSS JOIN "references" u ON u.id = used.reference_id
  CROSS JOIN "references" m ON m.file_path = u.file_path AND m.line_start = u.line_start
    AND m.kind = 'member'
  WHERE used.resolved_symbol_id = object.id
    AND CASE m.is_write
      WHEN 1 THEN m.column_start = u.column_end + 1
        AND c.callee_name = o.name || '.' || m.name
      ELSE m.name = 'assign' AND m.column_end + 1 = u.column_start AND EXISTS (
        SELECT 1 FROM calls a
        WHERE a.file_path = m.file_path AND a.line_start = m.line_start
          AND a.column_start = m.column_start AND a.callee_name = 'Object.assign')
    END)
