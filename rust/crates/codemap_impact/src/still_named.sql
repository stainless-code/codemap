WITH RECURSIVE
-- What each file calls the target, for those that import from it.
offered(file_path, name) AS (
  SELECT e.file_path, e.name
  FROM json_each(?) target
  CROSS JOIN symbols s ON s.id = target.value AND s.scope_local_id = 0 AND s.parent_name IS NULL
  CROSS JOIN exports e ON e.file_path = s.file_path AND e.is_re_export = 0
    AND COALESCE(e.re_export_imported_name, e.name) = s.name
  UNION
  SELECT e.file_path, iif(e.name = '*', o.name, e.name)
  FROM offered o
  CROSS JOIN dependencies d ON d.to_path = o.file_path
  CROSS JOIN exports e ON e.file_path = d.from_path AND e.re_export_resolved_path = o.file_path
    AND (e.re_export_imported_name = o.name OR e.name = '*' AND o.name != 'default')
)
-- `export * from` names nothing, so it goes on without the target.
SELECT e.file_path, e.line_start
FROM offered o
CROSS JOIN dependencies d ON d.to_path = o.file_path
CROSS JOIN exports e ON e.file_path = d.from_path AND e.re_export_resolved_path = o.file_path
  AND e.re_export_imported_name = o.name AND e.name != '*'
UNION
SELECT p.file_path, COALESCE(p.imported_line, p.line)
FROM offered o
CROSS JOIN imports i ON i.resolved_path = o.file_path
CROSS JOIN import_specifiers p ON p.import_id = i.id AND p.imported_name = o.name
-- Nobody knows what a component does with its imports.
WHERE p.file_path NOT IN (SELECT path FROM import_only_files)
