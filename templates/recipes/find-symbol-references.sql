WITH
params(name, file_path, path_prefix, row_limit) AS (
  SELECT ?, ?, ?, ?
),
uses(
  file_path, line_start, column_start, column_end, kind, is_write,
  resolution_kind, scope_local_id
) AS (
  SELECT
    r.file_path, r.line_start, r.column_start, r.column_end, r.kind, r.is_write,
    b.resolution_kind, r.scope_local_id
  FROM params p
  CROSS JOIN symbols s ON s.name = p.name AND s.file_path = p.file_path
  CROSS JOIN bindings b ON b.resolved_symbol_id = s.id
  CROSS JOIN "references" r ON r.id = b.reference_id
  UNION ALL
  -- `this.name()`, `super.name()`, `ns.name()`: a member has no binding, but its
  -- call leads to the symbol. `this.#name()` has no reference either, so its
  -- scope is that of the calling function.
  SELECT
    c.file_path, c.line_start, c.column_start, c.column_end, 'member', 0,
    c.callee_resolution_kind,
    COALESCE(
      (
        SELECT r.scope_local_id
        FROM "references" r
        WHERE r.file_path = c.file_path
          AND r.line_start = c.line_start
          AND r.column_start = c.column_start
          AND r.kind = 'member'
      ),
      (
        SELECT own.local_id
        FROM symbols caller
        CROSS JOIN scopes own ON own.file_path = caller.file_path
          AND own.owner_symbol_name = caller.name
          AND caller.scope_local_id IN (own.parent_local_id, own.local_id)
        WHERE caller.id = c.caller_symbol_id
        LIMIT 1
      )
    )
  FROM params p
  CROSS JOIN symbols s ON s.name = p.name AND s.file_path = p.file_path
  CROSS JOIN calls c ON c.callee_symbol_id = s.id
  WHERE c.is_method_call = 1
)
SELECT
  u.file_path,
  u.line_start,
  u.column_start,
  u.column_end,
  u.kind,
  u.is_write,
  u.resolution_kind,
  sc.kind AS scope_kind,
  sc.owner_symbol_name AS scope_owner
FROM uses u
CROSS JOIN params p
LEFT JOIN scopes sc
  ON sc.file_path = u.file_path AND sc.local_id = u.scope_local_id
WHERE substr(u.file_path, 1, length(p.path_prefix)) = p.path_prefix
ORDER BY u.file_path, u.line_start, u.column_start
LIMIT (SELECT row_limit FROM params);
