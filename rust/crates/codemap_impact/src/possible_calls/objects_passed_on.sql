WITH uses(object, reference_id) AS (
  SELECT value, b.reference_id
  FROM json_each(?) CROSS JOIN bindings b ON b.resolved_symbol_id = value
  UNION
  SELECT value ->> 'symbol_id', value ->> 'id' FROM json_each(?)
)
SELECT DISTINCT u.object, r.file_path, r.line_start
FROM uses u
CROSS JOIN "references" r ON r.id = u.reference_id
WHERE r.kind IN ('value', 'member') AND r.is_write = 0 AND r.taken_members IS NULL
  -- `api.save` takes one member, `api[key]` may take any.
  AND NOT EXISTS (
    SELECT 1 FROM "references" next
    WHERE next.file_path = r.file_path AND next.line_start = r.line_start
      AND next.kind = 'member'
      AND next.column_start = r.column_end + 1 + next.is_optional_member)
  AND {not_import_or_export}
