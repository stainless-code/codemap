-- Also the classes below that have none of their own.
WITH RECURSIVE made(id, maker) AS (
  SELECT own.id, m.name
  FROM json_each(?) maker
  CROSS JOIN symbols m ON m.id = maker.value
  CROSS JOIN symbols own ON own.name = m.parent_name AND own.file_path = m.file_path
    AND own.class_scope_id = m.class_scope_id AND own.kind = 'class'
  UNION
  SELECT child.id, made.maker
  FROM made CROSS JOIN type_heritage h ON h.base_symbol_id = made.id AND h.relation = 'extends'
  CROSS JOIN symbols child ON child.name = h.child_name AND child.file_path = h.child_file_path
    AND child.class_scope_id = h.child_class_scope_id AND child.kind = 'class'
  WHERE NOT EXISTS (
    SELECT 1 FROM symbols own
    WHERE own.file_path = child.file_path AND own.name = made.maker
      AND own.class_scope_id = child.class_scope_id AND own.id != child.id)
)
SELECT DISTINCT id FROM made
