SELECT i.file_path AS importer, i.source, s.imported_name AS name, i.resolved_path AS file_path
FROM imports i
CROSS JOIN import_specifiers s ON s.import_id = i.id AND s.kind IN ('named', 'default')
UNION
SELECT file_path, re_export_source, re_export_imported_name, re_export_resolved_path
FROM exports
WHERE is_re_export = 1 AND re_export_imported_name IS NOT NULL
