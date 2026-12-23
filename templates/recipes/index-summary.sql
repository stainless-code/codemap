WITH call_sites AS (
  SELECT callee_symbol_id, callee_resolution_kind
  FROM calls
  WHERE provenance IS NULL OR provenance = 'ast'
)
SELECT
  (SELECT COUNT(*) FROM files) AS files,
  (SELECT COUNT(*) FROM symbols) AS symbols,
  (SELECT COUNT(*) FROM imports) AS imports,
  (SELECT COUNT(*) FROM components) AS components,
  (SELECT COUNT(*) FROM dependencies) AS dependencies,
  (SELECT COUNT(*) FROM call_sites) AS calls,
  (SELECT COUNT(*) FROM call_sites WHERE callee_symbol_id IS NOT NULL) AS calls_with_target,
  (SELECT COUNT(*) FROM call_sites WHERE callee_resolution_kind IS NULL OR callee_resolution_kind = 'unresolved') AS calls_unresolved
