SELECT
  file_path,
  line_start,
  kind,
  name,
  CASE
    WHEN is_only = 1 THEN 'only'
    WHEN is_skipped = 1 THEN 'skipped'
    WHEN is_todo = 1 THEN 'todo'
    ELSE 'conditional'
  END AS status,
  framework
FROM test_suites
WHERE is_skipped = 1 OR is_only = 1 OR is_todo = 1 OR is_conditional = 1
ORDER BY
  CASE status WHEN 'only' THEN 0 WHEN 'skipped' THEN 1 WHEN 'todo' THEN 2 ELSE 3 END,
  file_path,
  line_start,
  name;
