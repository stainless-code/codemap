WITH {namespaces}
SELECT m.module, m.file_path, m.name, EXISTS (
  SELECT 1 FROM exports e
  WHERE e.file_path = m.file_path AND e.name = m.name AND e.kind = 'internal'
) AS is_internal
FROM (
  SELECT module, file_path, name FROM namespaces
  UNION
  SELECT file_path, NULL, NULL FROM namespaces
  UNION
  SELECT i.resolved_path, NULL, NULL
  FROM import_specifiers s CROSS JOIN imports i ON i.id = s.import_id
  WHERE s.kind = 'namespace'
  UNION
  SELECT resolved_path, NULL, NULL FROM imports WHERE kind = 'require'
  UNION
  SELECT resolved_path, NULL, NULL FROM dynamic_imports
) m
WHERE m.module IN (SELECT path FROM files)
