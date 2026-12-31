{offers},
whole_imports(module, file_path, local_name) AS MATERIALIZED (
  SELECT i.resolved_path, s.file_path, s.local_name
  FROM import_specifiers s
  CROSS JOIN imports i ON i.id = s.import_id AND i.resolved_path IS NOT NULL
  WHERE s.kind = 'namespace' AND ({is_any_imported_whole} OR EXISTS (
    SELECT 1 FROM offers f
    CROSS JOIN re_export_chains r ON r.to_file = f.file_path AND {is_namespace_chain}))
),
namespaces(file_path, name, module, length) AS (
  SELECT DISTINCT file_path, NULL, NULL, 1 FROM offers
  UNION
  SELECT e.file_path, e.name, n.file_path, n.length + 1
  FROM namespaces n
  {exported_as_namespace}
  WHERE n.length < {longest_path}
  UNION
  SELECT r.from_file, r.from_name, n.file_path, n.length + 1
  FROM namespaces n
  {exported_as_namespace}
  CROSS JOIN re_export_chains r ON r.to_file = e.file_path
    AND r.to_name IN (e.name, s.local_name)
  WHERE n.length < {longest_path}
  UNION
  SELECT r.from_file, r.from_name, n.file_path, n.length + 1
  FROM namespaces n
  CROSS JOIN re_export_chains r ON r.to_file = n.file_path AND {is_namespace_chain}
  WHERE n.length < {longest_path}
),
paths(symbol_id, module, name, path, length) AS (
  SELECT id, file_path, name, name, 1 FROM offers
  UNION
  SELECT p.symbol_id, n.file_path, n.name, n.name || '.' || p.path, p.length + 1
  FROM paths p CROSS JOIN namespaces n ON n.module = p.module
  WHERE p.length < {longest_path}
)
SELECT p.symbol_id, p.module, p.path,
       CASE WHEN s.kind IN ('interface', 'type') THEN 'type'
            WHEN s.kind NOT IN ('class', 'enum', 'namespace') THEN 'value' END AS space,
       p.length > 1 AND EXISTS (
         SELECT 1 FROM exports e
         WHERE e.file_path = p.module AND e.kind = 'internal'
           AND e.name = substr(p.path, 1, instr(p.path, '.') - 1)
       ) AS is_internal
FROM paths p CROSS JOIN symbols s ON s.id = p.symbol_id
