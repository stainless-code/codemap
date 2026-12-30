WITH paths(path) AS (SELECT value FROM json_each(?))
SELECT path AS wanted, file_path
FROM (
  SELECT p.path, d.from_path AS file_path
  FROM paths p CROSS JOIN dependencies d ON d.to_path = p.path
  UNION
  SELECT p.path, i.file_path
  FROM paths p
  CROSS JOIN package_entries e ON e.file_path = p.path AND e.kind = 'export'
  CROSS JOIN imports i ON i.source = {ENTRY_NAME} AND i.resolved_path IS NULL
)
WHERE file_path != path
