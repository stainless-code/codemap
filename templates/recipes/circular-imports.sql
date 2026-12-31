WITH arrows(kind, text) AS (
  VALUES ('static', ' -> '), ('lazy', ' -lazy-> '), ('type', ' -type-> ')
),
-- The first step of each way: `src/a.ts -lazy-> src/b.ts -> src/a.ts`
steps AS MATERIALIZED (
  SELECT c.file_path, d.to_path, a.kind AS arrow
  FROM module_cycles c
  CROSS JOIN arrows a
  CROSS JOIN dependencies d ON d.from_path = c.file_path
  WHERE substr(c.path, length(c.file_path) + 1, length(a.text) + length(d.to_path) + 2)
    = a.text || d.to_path || ' -'
  UNION ALL
  -- Python runs `sub/__init__.py` on the way to `sub/x.py`.
  SELECT c.file_path, f.path, a.kind
  FROM module_cycles c
  CROSS JOIN arrows a
  CROSS JOIN files f ON f.path = substr(
    c.path, length(c.file_path || a.text) + 1,
    instr(substr(c.path, length(c.file_path || a.text) + 1), '__init__.py') + 10
  )
  WHERE f.language = 'python' AND substr(c.path, length(c.file_path) + 1, length(a.text)) = a.text
),
places AS (
  SELECT s.file_path, s.arrow, i.line_number AS line_start,
    CASE WHEN i.is_type_only = 1 THEN 'type' WHEN i.kind = 'lazy' THEN 'lazy' ELSE 'static' END AS kind
  FROM steps s
  CROSS JOIN imports i ON i.file_path = s.file_path AND (
    i.resolved_path = s.to_path
    OR s.to_path GLOB '*/__init__.py'
      AND substr(i.resolved_path, 1, length(s.to_path) - 11) = substr(s.to_path, 1, length(s.to_path) - 11)
  )
  UNION ALL
  SELECT s.file_path, s.arrow, ifnull(e.statement_line_start, e.line_start), iif(e.is_type_only = 1, 'type', 'static')
  FROM steps s
  CROSS JOIN exports e ON e.file_path = s.file_path AND e.re_export_resolved_path = s.to_path
  UNION ALL
  SELECT s.file_path, s.arrow, d.line_start, iif(d.source_kind = 'type', 'type', 'lazy')
  FROM steps s
  CROSS JOIN dynamic_imports d ON d.file_path = s.file_path AND d.resolved_path = s.to_path
)
SELECT
  c.cycle_id,
  c.cycle_size,
  c.kind,
  c.file_path,
  (
    SELECT p.line_start FROM places p
    WHERE p.file_path = c.file_path
    ORDER BY p.kind != p.arrow, p.line_start
    LIMIT 1
  ) AS line_start,
  c.path
FROM module_cycles c
WHERE c.kind <> 'type'
   OR ?
ORDER BY
  CASE c.kind WHEN 'static' THEN 0 WHEN 'lazy' THEN 1 ELSE 2 END,
  c.cycle_size DESC,
  c.cycle_id,
  c.file_path;
