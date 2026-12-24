WITH params(row_limit) AS (
  SELECT ?
)
SELECT
  s.name,
  s.file_path,
  s.line_start,
  c.coverage_pct
FROM symbols s
CROSS JOIN params p
LEFT JOIN coverage c
  ON  c.file_path  = s.file_path
  AND c.name       = s.name
  AND c.line_start = s.line_start
WHERE s.is_exported = 1
  AND s.kind = 'function'
  AND s.body_line_count IS NOT NULL
  AND s.file_path IN (SELECT file_path FROM coverage)
  AND s.file_path NOT IN (SELECT file_path FROM test_suites)
  AND s.file_path NOT GLOB '*.test.*'
  AND s.file_path NOT GLOB '*.spec.*'
  AND '/' || s.file_path NOT GLOB '*/__tests__/*'
ORDER BY c.coverage_pct ASC NULLS LAST, s.file_path ASC, s.line_start ASC, s.name ASC
LIMIT (SELECT row_limit FROM params)
