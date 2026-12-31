WITH wanted(place, file_path, name, symbol_id) AS MATERIALIZED (
  SELECT key, value ->> 0, value ->> 1, value ->> 2 FROM json_each(?)
),
uses(place, symbol_id, reference_id, resolved_symbol_id) AS (
  SELECT w.place, NULL, r.id, b.resolved_symbol_id
  FROM wanted w
  CROSS JOIN "references" r ON r.name = w.name AND r.file_path = w.file_path
  CROSS JOIN bindings b ON b.reference_id = r.id
    AND b.resolution_kind IN ('imported', 're-exported')
  WHERE w.symbol_id IS NULL
  UNION ALL
  -- Not by the name: hundreds of functions in a file can each have a `mod`.
  SELECT w.place, w.symbol_id, b.reference_id, w.symbol_id
  FROM wanted w CROSS JOIN bindings b ON b.resolved_symbol_id = w.symbol_id
)
SELECT r.id, r.file_path, r.line_start, r.column_start, r.name,
       r.kind = 'type' AS is_type,
       NOT {not_closing_tag} AS is_closing_tag,
       u.symbol_id AS local_symbol_id, r.taken_members
FROM uses u
CROSS JOIN wanted w ON w.place = u.place
CROSS JOIN "references" r ON r.id = u.reference_id
  AND r.name = w.name AND r.file_path = w.file_path
LEFT JOIN symbols t ON t.id = u.resolved_symbol_id
WHERE r.kind != 'member' AND r.is_write = 0
  AND (t.name_line, t.name_column_start) IS NOT (r.line_start, r.column_start)
  AND {not_import_or_export}
ORDER BY u.place, r.id
