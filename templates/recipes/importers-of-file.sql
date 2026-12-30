WITH params(target, row_limit) AS (
  SELECT ?, ?
),
uses AS (
  SELECT i.file_path, i.kind, i.line_number AS line, s.imported_name AS name
  FROM params p
  JOIN imports i ON i.resolved_path = p.target
  LEFT JOIN import_specifiers s ON s.import_id = i.id AND s.kind != 'side-effect'
  UNION ALL
  SELECT e.file_path, 're-export', e.line_start, COALESCE(e.re_export_imported_name, e.name)
  FROM params p
  JOIN exports e ON e.re_export_resolved_path = p.target AND e.is_re_export = 1
    AND e.kind <> 'internal'
  UNION ALL
  SELECT d.file_path, iif(d.source_kind = 'type', 'type', 'dynamic'), d.line_start, d.type_taken
  FROM params p
  JOIN dynamic_imports d ON d.resolved_path = p.target
)
SELECT
  file_path,
  kind,
  MIN(line) AS line_start,
  GROUP_CONCAT(DISTINCT name) AS names
FROM uses
GROUP BY file_path, kind
ORDER BY file_path, kind
LIMIT (SELECT row_limit FROM params);
