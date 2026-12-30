WITH RECURSIVE owners(id) AS (
  SELECT own.id
  FROM json_each(?) target
  CROSS JOIN symbols t ON t.id = target.value
  CROSS JOIN symbols own ON own.name = t.parent_name AND own.file_path = t.file_path
    AND own.class_scope_id = t.class_scope_id AND own.kind IN ('class', 'interface')
),
heirs(id) AS (
  SELECT id FROM owners
  UNION
  SELECT child.id FROM heirs
  CROSS JOIN type_heritage h ON h.base_symbol_id = heirs.id
  CROSS JOIN symbols child ON child.name = h.child_name
    AND child.file_path = h.child_file_path AND child.class_scope_id = h.child_class_scope_id
),
related(id) AS (
  SELECT id FROM heirs
  UNION
  SELECT h.base_symbol_id FROM related
  CROSS JOIN symbols child ON child.id = related.id
  CROSS JOIN type_heritage h ON h.child_file_path = child.file_path
    AND h.child_class_scope_id = child.class_scope_id
  WHERE h.base_symbol_id IS NOT NULL
)
SELECT s.id, s.kind, s.id IN (SELECT id FROM owners) AS is_owner
FROM related CROSS JOIN symbols s ON s.id = related.id
