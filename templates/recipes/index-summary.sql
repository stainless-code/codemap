-- One caller of one name counts once, however often it calls. File by file, or
-- SQLite sorts the calls of all files at once.
WITH call_pairs AS (
  SELECT
    MAX(callee_symbol_id IS NOT NULL AND callee_resolution_kind IS NOT 'library') AS has_target,
    MIN(callee_resolution_kind IS NULL OR callee_resolution_kind = 'unresolved') AS unresolved
  FROM files
  CROSS JOIN calls ON file_path = path
  WHERE provenance IS NULL OR provenance = 'ast'
  GROUP BY path, caller_scope, callee_name, is_constructor_call
)
SELECT
  (SELECT COUNT(*) FROM files) AS files,
  (SELECT COUNT(*) FROM symbols) AS symbols,
  (SELECT COUNT(*) FROM imports) AS imports,
  (SELECT COUNT(*) FROM components) AS components,
  (SELECT COUNT(*) FROM dependencies) AS dependencies,
  (SELECT COUNT(*) FROM call_pairs) AS calls,
  (SELECT COUNT(*) FROM call_pairs WHERE has_target) AS calls_with_target,
  (SELECT COUNT(*) FROM call_pairs WHERE unresolved) AS calls_unresolved
