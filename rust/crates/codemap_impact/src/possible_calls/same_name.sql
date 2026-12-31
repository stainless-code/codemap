WITH
class_methods AS MATERIALIZED (
  SELECT step.value ->> 'step' AS step, mine.name, own.id AS class_id,
         {is_static} AS is_static
  FROM json_each(?) step
  CROSS JOIN json_each(step.value, '$.ids') id
  CROSS JOIN symbols mine ON mine.id = id.value AND {is_public}
    AND mine.file_path NOT IN (SELECT path FROM other_language_files)
  CROSS JOIN symbols own ON own.name = mine.parent_name AND own.file_path = mine.file_path
    AND own.class_scope_id = mine.class_scope_id AND own.kind != 'interface'
),
interface_members AS MATERIALIZED (
  SELECT wanted.name, wanted.id AS member_id, i.id AS interface_id
  FROM (SELECT DISTINCT name FROM class_methods) c
  CROSS JOIN symbols wanted ON wanted.name = c.name AND wanted.kind IN ('method', 'property')
  CROSS JOIN symbols i ON i.name = wanted.parent_name AND i.kind = 'interface'
    AND i.file_path = wanted.file_path AND i.class_scope_id = wanted.class_scope_id
  WHERE EXISTS (SELECT 1 FROM calls c WHERE c.callee_symbol_id = wanted.id)
)
SELECT step, class_id, is_static, member_id, interface_id
FROM interface_members CROSS JOIN class_methods USING (name)
