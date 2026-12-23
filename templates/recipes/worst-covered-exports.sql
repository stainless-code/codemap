SELECT
  s.name,
  s.file_path,
  s.line_start,
  COALESCE(c.coverage_pct, 0) AS coverage_pct
FROM symbols s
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
ORDER BY coverage_pct ASC, s.file_path ASC, s.line_start ASC
LIMIT 20
