{OFFERS}
SELECT DISTINCT o.id AS wanted, i.file_path
FROM offers o
CROSS JOIN imports i ON i.resolved_path = o.file_path
CROSS JOIN import_specifiers s ON s.imported_name = o.name AND s.file_path = i.file_path
  AND s.import_id = i.id AND s.kind IN ('named', 'default')
WHERE NOT EXISTS (
  SELECT 1 FROM exports e
  WHERE e.file_path = i.file_path AND e.is_re_export = 1
    AND e.re_export_source = i.source AND e.re_export_imported_name = s.imported_name
)
