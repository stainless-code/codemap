WITH wanted(id) AS (SELECT value FROM json_each(?))
SELECT symbol_id, file_path, line_start
FROM (
  SELECT used.id AS symbol_id, r.file_path, r.line_start
  FROM wanted
  CROSS JOIN symbols used ON used.id = wanted.id
  CROSS JOIN bindings b ON b.resolved_symbol_id = used.id
  CROSS JOIN "references" r ON r.id = b.reference_id
  WHERE {NOT_IMPORT_OR_EXPORT}
  UNION
  SELECT c.callee_symbol_id, c.file_path, c.line_start
  FROM wanted
  CROSS JOIN calls c ON c.callee_symbol_id = wanted.id
  WHERE (c.provenance IS NULL OR c.provenance = 'ast') AND c.callee_resolution_kind IS NOT 'library'
  UNION
  SELECT u.symbol_id, u.file_path, u.line_start
  FROM wanted
  CROSS JOIN import_only_uses u ON u.symbol_id = wanted.id
  WHERE u.is_whole_module = 0
  UNION
  SELECT value ->> 0, value ->> 1, value ->> 2
  FROM json_each(?)
)
ORDER BY file_path, line_start
