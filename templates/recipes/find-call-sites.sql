-- Many calls share a name, so each name is compared once.
WITH params(callee, path_prefix, row_limit) AS (SELECT ?, ?, ?),
names(name) AS MATERIALIZED (SELECT DISTINCT callee_name FROM calls)
SELECT c.file_path, c.caller_name, c.caller_scope, c.callee_name, c.line_start,
       c.column_start, c.column_end, c.args_count, c.is_method_call,
       c.is_constructor_call, c.is_optional_chain
FROM params p
CROSS JOIN names n
CROSS JOIN calls c ON c.callee_name = n.name
WHERE (n.name = p.callee
    OR substr(n.name, -length(p.callee) - 1) = '.' || p.callee
    OR substr(n.name, -length(p.callee) - 2) = '::' || p.callee)
  AND substr(c.file_path, 1, length(p.path_prefix)) = p.path_prefix
  AND c.provenance IS NOT 'creates'
ORDER BY c.file_path, c.line_start, c.column_start
LIMIT (SELECT row_limit FROM params);
