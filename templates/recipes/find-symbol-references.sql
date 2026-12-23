WITH
params(name, file_path) AS (
  SELECT ?, ?
),
uses(reference_id, resolution_kind) AS (
  SELECT b.reference_id, b.resolution_kind
  FROM params p
  CROSS JOIN symbols s ON s.name = p.name AND s.file_path = p.file_path
  CROSS JOIN bindings b ON b.resolved_symbol_id = s.id
  UNION ALL
  -- `this.name()`, `super.name()`, `ns.name()`: a member has no binding, but its
  -- call leads to the symbol.
  SELECT r.id, c.callee_resolution_kind
  FROM params p
  CROSS JOIN symbols s ON s.name = p.name AND s.file_path = p.file_path
  CROSS JOIN calls c ON c.callee_symbol_id = s.id
  CROSS JOIN "references" r
    ON r.file_path = c.file_path
   AND r.line_start = c.line_start
   AND r.column_start = c.column_start
   AND r.kind = 'member'
  WHERE c.is_method_call = 1
)
SELECT
  r.file_path,
  r.line_start,
  r.column_start,
  r.column_end,
  r.kind,
  r.is_write,
  u.resolution_kind,
  sc.kind AS scope_kind,
  sc.owner_symbol_name AS scope_owner
FROM uses u
JOIN "references" r ON r.id = u.reference_id
LEFT JOIN scopes sc
  ON sc.file_path = r.file_path AND sc.local_id = r.scope_local_id
ORDER BY r.file_path, r.line_start, r.column_start;
