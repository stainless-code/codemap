WITH wanted(key, name, class) AS MATERIALIZED (
  SELECT key, value ->> 0, value ->> 1 FROM json_each(?)
)
SELECT w.key, m.file_path, m.line_start
FROM wanted w
CROSS JOIN runtime_markers m ON m.kind = 'asked-name' AND m.detail = w.name
UNION
SELECT w.key, m.file_path, m.line_start
FROM wanted w
CROSS JOIN runtime_markers m ON m.kind = 'text-name' AND m.detail IN (w.name, w.class || '.' || w.name)
WHERE w.class IS NOT NULL
UNION
-- `on_*`
SELECT w.key, m.file_path, m.line_start
FROM (
  SELECT kind, detail, file_path, line_start FROM runtime_markers
  WHERE kind IN ('asked-name', 'text-name') AND instr(detail, '*') > 0
) m
CROSS JOIN wanted w ON w.name GLOB m.detail AND length(w.name) >= length(m.detail)
  AND (w.class IS NOT NULL OR m.kind = 'asked-name')
