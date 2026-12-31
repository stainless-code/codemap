WITH wanted(key, name, class) AS MATERIALIZED (
  SELECT key, value ->> 0, value ->> 1 FROM json_each(?)
),
-- `on_*`
parts AS MATERIALIZED (
  SELECT kind, detail, file_path, line_start FROM runtime_markers
  WHERE kind IN ('asked-name', 'text-name') AND instr(detail, '*') > 0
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
SELECT w.key, m.file_path, m.line_start
FROM parts m
CROSS JOIN wanted w ON w.name GLOB m.detail AND length(w.name) >= length(m.detail)
  AND (w.class IS NOT NULL OR m.kind = 'asked-name')
WHERE m.detail <> '_*'
UNION
-- `f"_{handler}"` for `_on_click`, where another line has `f"on_{event}"`. Alone it would
-- mean every private name.
SELECT w.key, m.file_path, m.line_start
FROM parts m
CROSS JOIN wanted w ON w.name GLOB '_?*'
  AND (w.class IS NOT NULL OR m.kind = 'asked-name')
WHERE m.detail = '_*' AND EXISTS (
  SELECT 1 FROM parts p
  WHERE p.detail <> '_*' AND substr(w.name, 2) GLOB p.detail
    AND length(w.name) > length(p.detail)
)
