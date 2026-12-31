SELECT DISTINCT substr(first_step, 2), file_path, line_start
FROM (
  SELECT d.file_path, d.line_start,
         CASE WHEN s.value_type GLOB '[[]"require"*'
           THEN s.value_type ->> 2 ELSE s.value_type ->> 1 END AS first_step
  FROM dynamic_imports d
  CROSS JOIN symbols s ON s.file_path = d.file_path
    AND d.line_start - s.line_start BETWEEN 0 AND 100
    AND (s.value_type GLOB '[[]{"import":null}*' OR s.value_type GLOB '[[]"require",[[][[]*'
      -- The path is a call here, or a text like in every other `require`.
      OR s.value_type GLOB '[[]"require",*' AND s.line_start = d.line_start)
  WHERE d.source_kind = 'expression'
)
WHERE first_step GLOB '.*'
