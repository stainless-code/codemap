(s.kind IN ('const', 'let', 'var') AND (
-- The signature of a destructured name has no 'const'.
s.signature NOT LIKE s.kind || ' %'
OR EXISTS (
  SELECT 1 FROM "references" m
  WHERE m.name = s.name AND m.file_path = s.file_path AND m.kind = 'member'
    AND m.is_write = 0 AND (m.scope_local_id = s.scope_local_id
        AND m.line_start BETWEEN s.line_start AND s.line_end
      OR (m.scope_local_id, m.line_start) IN (
        SELECT w.scope_local_id, w.line_start
        FROM bindings b CROSS JOIN "references" w ON w.id = b.reference_id
        WHERE b.resolved_symbol_id = s.id AND w.is_write = 1)))))
