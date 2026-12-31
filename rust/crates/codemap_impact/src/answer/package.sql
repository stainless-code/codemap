WITH loads AS (
  SELECT i.file_path, i.line_number, i.line_end, i.kind, i.specifiers
  FROM json_each(?1) name
  CROSS JOIN imports i ON i.source = name.value
    -- `0` comes behind `/`.
    OR i.source > name.value || '/' AND i.source < name.value || '0'
  WHERE i.file_path NOT IN (SELECT path FROM other_language_files)
    AND (i.resolved_path IS NULL OR instr(i.resolved_path, 'node_modules/') > 0)
),
-- `Observable`, `of as just`, `* as rxjs`
names AS (
  SELECT DISTINCT l.*,
    substr(one.value, CASE instr(one.value, ' as ') WHEN 0 THEN 1 ELSE instr(one.value, ' as ') + 4 END) AS name
  FROM loads l CROSS JOIN json_each(l.specifiers) one
),
uses AS (
  SELECT r.file_path, r.line_start, r.column_start, r.name
  FROM names n
  CROSS JOIN "references" r ON r.file_path = n.file_path AND r.name = n.name
  CROSS JOIN bindings b ON b.reference_id = r.id
  LEFT JOIN symbols s ON s.id = b.resolved_symbol_id
  WHERE CASE n.kind
    WHEN 'require' THEN s.file_path = n.file_path
      AND s.line_start <= COALESCE(n.line_end, n.line_number) AND s.line_end >= n.line_number
      AND (r.line_start, r.column_start) != (s.name_line, s.name_column_start)
    ELSE b.resolution_kind = 'imported' END
    AND {NOT_IMPORT_OR_EXPORT} AND {NOT_CLOSING_TAG}
  UNION
  -- What a function loads by itself, it uses.
  SELECT file_path, line_number, 0, '' FROM loads WHERE kind = 'require' AND specifiers = '[]'
  UNION
  SELECT d.file_path, d.line_start, d.column_start, 'import'
  FROM json_each(?1) name
  CROSS JOIN dynamic_imports d ON d.source_kind IN ('literal', 'type') AND (d.source_text = name.value
    OR substr(d.source_text, 1, length(name.value) + 1) = name.value || '/')
  WHERE d.resolved_path IS NULL OR instr(d.resolved_path, 'node_modules/') > 0
)
SELECT u.file_path, u.line_start, u.column_start, u.name, h.id, h.name, h.line_start
FROM uses u LEFT JOIN symbols h ON h.id = (
  SELECT s.id FROM symbols s
  WHERE s.file_path = u.file_path AND s.line_start <= u.line_start AND s.line_end >= u.line_start
    AND (s.kind IN ('function', 'method', 'getter', 'setter', 'class', 'interface', 'type', 'enum')
      OR s.kind IN ('const', 'let') AND s.scope_local_id = 0 AND s.parent_name IS NULL)
  ORDER BY s.line_end - s.line_start, s.id DESC LIMIT 1
)
ORDER BY u.file_path, u.line_start, u.column_start
