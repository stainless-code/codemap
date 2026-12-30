WITH loads AS (
  SELECT file_path, line_start, source_kind = 'template' AS is_template,
         trim(source_text, '`') AS text
  FROM dynamic_imports
  WHERE source_kind IN ('template', 'expression')
)
SELECT l.file_path, l.line_start,
       COALESCE(s.value || IIF(l.is_template, substr(l.text, instr(l.text, '}') + 1), ''), l.text) AS pattern
FROM loads l
LEFT JOIN symbols s ON s.file_path = l.file_path AND s.kind = 'const'
  AND s.name = CASE
    WHEN NOT l.is_template THEN l.text
    WHEN l.text GLOB '${*' THEN substr(l.text, 3, instr(l.text, '}') - 3)
  END
WHERE pattern GLOB '.*'
