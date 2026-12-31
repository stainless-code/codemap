-- Blocks and functions without a name have made-up ones such as `$anon_7`, which
-- say nothing and change with each edit.
WITH waits AS (
  SELECT *, instr(caller_scope, '$anon') AS made_up, instr(awaited_expression, char(10)) AS line_break
  FROM async_calls
  WHERE in_loop = 1
)
SELECT
  file_path,
  line_start,
  nullif(iif(made_up > 0, rtrim(substr(caller_scope, 1, made_up - 1), '.'), caller_scope), '')
    AS function,
  awaited_callee_name,
  iif(line_break > 0, rtrim(substr(awaited_expression, 1, line_break - 1), char(13) || ' ') || ' …', awaited_expression)
    AS awaited_expression,
  in_try
FROM waits
ORDER BY file_path, line_start, awaited_expression, awaited_callee_name;
