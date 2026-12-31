WITH {wanted},
offered(step, name, file_path) AS MATERIALIZED (
  SELECT w.step, e.name, w.file_path
  FROM wanted w
  CROSS JOIN exports e ON e.file_path = w.file_path AND e.is_re_export = 0
    AND COALESCE(e.re_export_imported_name, e.name) = w.name
  UNION
  SELECT w.step, r.from_name, r.from_file
  FROM wanted w
  CROSS JOIN re_export_chains r ON r.to_file = w.file_path AND r.to_name = w.name
),
found(name, file_path, line_start, source) AS (
  SELECT p.imported_name, p.file_path, p.line, i.source
  FROM (SELECT DISTINCT name FROM offered) o
  CROSS JOIN import_specifiers p ON p.imported_name = o.name AND +p.is_type_only <= ?2
  CROSS JOIN imports i ON i.id = p.import_id AND i.resolved_path IS NULL
    AND i.is_type_only <= ?2
  WHERE p.file_path NOT IN (SELECT path FROM other_language_files)
  UNION
  SELECT e.re_export_imported_name, e.file_path, e.line_start, e.re_export_source
  FROM exports e
  WHERE e.is_re_export = 1 AND e.re_export_resolved_path IS NULL
    AND e.is_type_only <= ?2
    AND e.file_path NOT IN (SELECT path FROM other_language_files)
    AND e.re_export_imported_name IN (SELECT name FROM offered)
)
SELECT o.step, f.*, o.file_path AS offered_by
FROM found f CROSS JOIN offered o ON o.name = f.name
ORDER BY o.step, f.file_path, f.line_start
