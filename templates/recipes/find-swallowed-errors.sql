SELECT
  file_path,
  try_line_start AS line_start,
  try_line_end AS line_end,
  catch_param,
  catch_is_empty,
  catch_logs_only
FROM try_catch
WHERE has_catch = 1 AND (catch_is_empty = 1 OR catch_logs_only = 1)
ORDER BY file_path, try_line_start, try_line_end, catch_param;
