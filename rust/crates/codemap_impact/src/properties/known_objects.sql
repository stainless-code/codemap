WITH
used AS MATERIALIZED (
  SELECT r.* FROM json_each(?) wanted CROSS JOIN "references" r ON r.id = wanted.value
),
objects(use_id, name, id) AS MATERIALIZED (
  SELECT used.id, used.name, b.resolved_symbol_id
  FROM used
  CROSS JOIN "references" o ON o.file_path = used.file_path AND o.line_start = used.line_start
    AND o.kind = 'value'
    AND (used.kind = 'member' AND o.column_end + 1 + used.is_optional_member = used.column_start
      OR (used.kind = 'member' OR used.is_write = 1) AND o.column_start > used.column_end
        AND EXISTS (SELECT 1 FROM json_each(o.taken_members) WHERE value = used.name))
  CROSS JOIN bindings b ON b.reference_id = o.id
),
types(use_id, name, id, is_class_itself) AS (
  SELECT objects.use_id, objects.name, object.id, 1
  FROM objects CROSS JOIN symbols object ON object.id = objects.id AND object.kind = 'class'
  UNION
  SELECT objects.use_id, objects.name, b.resolved_symbol_id, 0
  FROM objects
  CROSS JOIN symbols object ON object.id = objects.id
  CROSS JOIN "references" r ON r.name = {type_name}
    AND r.file_path = object.file_path
    AND r.line_start BETWEEN object.line_start AND object.line_end
  CROSS JOIN bindings b ON b.reference_id = r.id
)
SELECT types.use_id, type.id AS type_id, type.kind AS type_kind, member.id AS member_id,
       types.is_class_itself
FROM types
CROSS JOIN symbols type ON type.id = types.id
LEFT JOIN symbols member ON member.name = types.name AND member.file_path = type.file_path
  AND member.kind IN ('property', 'getter', 'setter', 'method', 'param')
  AND member.parent_name = type.name AND member.class_scope_id = type.class_scope_id
  AND {is_static} = types.is_class_itself AND NOT {is_private}
UNION
SELECT used.id, own.id, own.kind, member.id, 0
FROM used
CROSS JOIN calls c ON c.file_path = used.file_path AND c.line_start = used.line_start
  AND c.column_start = used.column_start AND c.provenance = 'ast'
CROSS JOIN symbols member ON member.id = c.callee_symbol_id
LEFT JOIN symbols own ON own.file_path = member.file_path AND own.name = member.parent_name
  AND own.class_scope_id = member.class_scope_id AND own.kind IN ('class', 'interface')
