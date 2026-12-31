SELECT u.object, r.id, r.name
FROM (
  SELECT value AS object, b.reference_id
  FROM json_each(?) CROSS JOIN bindings b ON b.resolved_symbol_id = value
  UNION
  SELECT value ->> 'symbol_id', value ->> 'id' FROM json_each(?)
) u
CROSS JOIN "references" r ON r.id = u.reference_id
WHERE r.kind IN ('value', 'member') AND r.is_write = 0 AND r.taken_members IS NULL
  AND {not_import_or_export}
