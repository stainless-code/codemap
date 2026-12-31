WITH defaults(key, module) AS MATERIALIZED (
  SELECT one.key, one.value ->> 'file_path'
  FROM json_each(?) one
  WHERE EXISTS (
    SELECT 1 FROM exports e
    WHERE e.file_path = one.value ->> 'file_path' AND e.name = 'default' AND e.is_re_export = 0
      AND e.re_export_imported_name IS NULL AND e.line_start <= one.value ->> 'line_start'
  ) OR EXISTS (
    SELECT 1 FROM "references" m
    CROSS JOIN "references" e ON e.file_path = m.file_path AND e.line_start = m.line_start
      AND e.column_start = m.column_end + 1 AND e.name = 'exports' AND e.is_write = 1
    WHERE m.file_path = one.value ->> 'file_path' AND m.name = 'module'
      AND m.line_start <= one.value ->> 'line_start')
),
offered(key, module, name) AS (
  SELECT key, module, 'default' FROM defaults
  UNION
  SELECT d.key, r.from_file, r.from_name
  FROM defaults d CROSS JOIN re_export_chains r ON r.to_file = d.module AND r.to_name = 'default'
),
held(key, file_path, name) AS MATERIALIZED (
  SELECT o.key, p.file_path, p.local_name
  FROM offered o
  CROSS JOIN imports i ON i.resolved_path = o.module
  CROSS JOIN import_specifiers p ON p.import_id = i.id AND p.imported_name = o.name
  UNION
  SELECT o.key, i.file_path, substr(name.value, 6)
  FROM offered o
  CROSS JOIN imports i ON i.resolved_path = o.module AND i.kind = 'require'
  CROSS JOIN json_each(i.specifiers) name ON name.value GLOB '[*] as *'
)
SELECT DISTINCT h.key, r.file_path, r.line_start
FROM held h
CROSS JOIN "references" r ON r.name = h.name AND r.file_path = h.file_path
WHERE r.kind = 'value' AND r.is_write = 0 AND r.taken_members IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM "references" next
    WHERE next.file_path = r.file_path AND next.line_start = r.line_start
      AND next.column_start = r.column_end + 1 + next.is_optional_member)
  AND {not_import_or_export}
