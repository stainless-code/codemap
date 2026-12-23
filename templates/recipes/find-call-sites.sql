WITH params(callee) AS (SELECT ?)
SELECT c.file_path, c.caller_name, c.caller_scope, c.callee_name, c.line_start,
       c.column_start, c.column_end, c.args_count, c.is_method_call,
       c.is_constructor_call, c.is_optional_chain
FROM calls c
CROSS JOIN params p
WHERE (c.callee_name = p.callee
    OR substr(c.callee_name, -length(p.callee) - 1) = '.' || p.callee)
  AND (c.provenance IS NULL OR c.provenance = 'ast')
ORDER BY c.file_path, c.line_start, c.column_start;
