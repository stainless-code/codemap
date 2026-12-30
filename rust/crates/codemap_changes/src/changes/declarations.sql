WITH found AS (
  SELECT s.*, (
    s.scope_local_id = 0
      AND s.kind IN ('function', 'class', 'interface', 'type', 'enum', 'const', 'let', 'var', 'using', 'namespace')
      -- Not `declare module "x"`, which adds to another module.
      AND NOT (s.kind = 'namespace' AND s.name GLOB '*[^A-Za-z0-9_$.]*')
    OR s.kind IN ('method', 'getter', 'setter') AND s.name != 'constructor' AND EXISTS (
      SELECT 1 FROM symbols owner
      WHERE owner.file_path = s.file_path AND owner.kind = 'class'
        AND owner.class_scope_id = s.class_scope_id AND owner.scope_local_id = 0
    )
  ) AS is_declaration
  FROM json_each(?) wanted
  CROSS JOIN symbols s ON s.file_path = wanted.value
)
SELECT id, file_path, name, kind, signature, line_start, line_end, body_line_count,
       cognitive_complexity, is_declaration, is_exported, scope_local_id, class_scope_id,
       name_column_end - name_column_start AS name_width,
       EXISTS (
         SELECT 1 FROM components c WHERE c.file_path = found.file_path AND c.name = found.name
       ) AS is_component
FROM found
WHERE cognitive_complexity IS NOT NULL OR is_declaration
ORDER BY file_path, line_start, line_end DESC, id
