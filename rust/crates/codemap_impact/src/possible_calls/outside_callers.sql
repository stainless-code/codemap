WITH RECURSIVE
target(key, id, own_id, is_class, is_static, is_private) AS MATERIALIZED (
  SELECT one.key, m.id, own.id, m.kind = 'class',
         m.signature GLOB 'static *' OR m.signature GLOB 'p* static *',
         m.signature GLOB 'private *' OR m.name_column_end - m.name_column_start = length(m.name) + 1
  FROM json_each(?1) one
  CROSS JOIN symbols m ON m.id = one.value
  LEFT JOIN symbols own ON own.name = m.parent_name AND own.file_path = m.file_path
    AND own.class_scope_id = m.class_scope_id AND own.id != m.id
    AND own.kind IN ('class', 'interface')
),
-- Nothing else knows a private member.
open_target AS MATERIALIZED (
  SELECT * FROM target WHERE NOT is_private AND own_id IS NOT NULL AND NOT ?2
),
classes(key, id, is_static, name, file_path, class_scope) AS (
  SELECT t.key, own.id, t.is_static, own.name, own.file_path, own.class_scope_id
  FROM open_target t CROSS JOIN symbols own ON own.id = t.own_id
  UNION
  SELECT c.key, base.id, c.is_static, base.name, base.file_path, base.class_scope_id
  FROM classes c
  CROSS JOIN type_heritage h ON h.child_file_path = c.file_path AND h.child_name = c.name
    AND h.child_class_scope_id = c.class_scope
  CROSS JOIN symbols base ON base.id = h.base_symbol_id
)
SELECT key, 'decorator' AS way, d.name AS who, NULL AS class, d.file_path AS file_path,
       d.line AS line, 1 AS rank
FROM target t CROSS JOIN decorators d ON d.target_symbol_id = t.id
UNION ALL
SELECT key, 'class_decorator', d.name, own.name, d.file_path, d.line, 2
FROM open_target t
CROSS JOIN symbols own ON own.id = t.own_id
CROSS JOIN decorators d ON d.target_symbol_id = t.own_id
UNION ALL
-- `place(@Body() order: OrderDto)`: the decorator gets the class.
SELECT t.key, 'decorated_type', d.name, NULL, d.file_path, d.line, 2
FROM target t
CROSS JOIN bindings b ON b.resolved_symbol_id = t.id
CROSS JOIN "references" r ON r.id = b.reference_id AND r.kind = 'type'
CROSS JOIN decorators d ON d.file_path = r.file_path
  AND d.target_kind IN ('parameter', 'property')
CROSS JOIN symbols p ON p.id = d.target_symbol_id
  AND p.line_start = r.line_start AND p.value_type = json_quote(r.name)
WHERE t.is_class AND NOT ?2
UNION ALL
SELECT c.key, h.relation, h.base_simple_name, c.name, h.child_file_path, h.child_line_start, 3
FROM classes c
CROSS JOIN type_heritage h ON h.child_file_path = c.file_path AND h.child_name = c.name
  AND h.child_class_scope_id = c.class_scope
WHERE h.base_symbol_id IS NULL AND (h.relation = 'extends' OR NOT c.is_static)
  -- The first ones only call what the language does, the others are no code.
  AND h.base_simple_name NOT IN (
    'Error', 'TypeError', 'RangeError', 'SyntaxError', 'AggregateError',
    'Omit', 'Partial', 'Pick', 'Readonly', 'Record', 'Required')
ORDER BY key, rank, file_path, line
