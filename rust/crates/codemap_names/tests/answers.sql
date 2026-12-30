-- What `codemap_names::rebuild` found out, one line of text per answer. Both
-- versions print an index with it. `#1` is the id of a symbol in the case.
WITH named(id, text) AS (
  SELECT id, '#' || id || ' ' || kind || ' ' || name || ' at '
    || file_path || ':' || line_start || ':' || name_column_start
  FROM symbols
)
SELECT text FROM (
  SELECT 1 AS part, r.file_path AS file, r.id AS id,
    r.kind || ' ' || r.name || ' at ' || r.file_path || ':' || r.line_start || ':' || r.column_start
      || ' is ' || b.resolution_kind || CASE b.is_external WHEN 1 THEN ', not in the project' ELSE '' END
      || COALESCE(', ' || target.text, '') AS text
  FROM bindings b
  LEFT JOIN "references" r ON r.id = b.reference_id
  LEFT JOIN named target ON target.id = b.resolved_symbol_id
  UNION ALL
  SELECT 2, h.child_file_path, h.id,
    h.child_kind || ' ' || h.child_name || ' ' || h.relation || ' '
      || COALESCE(h.base_qualified_name, h.base_simple_name)
      || ' at ' || h.child_file_path || ':' || h.child_line_start || ' is ' || h.resolution_kind
      || COALESCE(', from ' || h.base_file_path, '') || COALESCE(', ' || base.text, '')
  FROM type_heritage h LEFT JOIN named base ON base.id = h.base_symbol_id
  UNION ALL
  SELECT 3, c.file_path, c.id,
    c.callee_name || '() at ' || c.file_path || ':' || c.line_start || ':' || c.column_start
      || ' is ' || COALESCE(c.callee_resolution_kind, 'unknown')
      || COALESCE(', ' || target.text, '') || COALESCE(', on ' || receiver.text, '')
  FROM calls c
  LEFT JOIN named target ON target.id = c.callee_symbol_id
  LEFT JOIN named receiver ON receiver.id = c.receiver_symbol_id
  UNION ALL
  SELECT 4, file_path, 0, 'calls in ' || file_path || ' depend on ' || source_path
  FROM call_sources
  UNION ALL
  SELECT 5, '', 0, 'test names that the project declares: ' || value
  FROM meta WHERE key = 'declared_test_globals' AND value <> '[]'
) ORDER BY part, file, id, text
