-- One caller of one name counts once, however often it calls.
WITH pairs AS (
  SELECT
    MAX(callee_resolution_kind IS NOT NULL AND callee_resolution_kind != 'unresolved') AS resolved,
    MAX(is_method_call = 1 AND (callee_resolution_kind IS NULL OR callee_resolution_kind = 'unresolved')) AS deferred
  FROM calls
  WHERE (provenance IS NULL OR provenance = 'ast')
  GROUP BY file_path, caller_scope, callee_name, is_constructor_call
)
SELECT
  COUNT(*) AS total_calls,
  COALESCE(SUM(resolved), 0) AS resolved_calls,
  COALESCE(SUM(deferred), 0) AS method_calls_deferred,
  (SELECT COUNT(*) FROM unresolved_calls) AS unresolved_queue,
  (SELECT value FROM meta WHERE key = 'unresolved_calls_residual') AS residual_meta
FROM pairs;
