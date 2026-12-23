SELECT
  cycle_id,
  cycle_size,
  kind,
  file_path,
  path
FROM module_cycles
WHERE kind <> 'type'
   OR ?
ORDER BY
  CASE kind WHEN 'static' THEN 0 WHEN 'lazy' THEN 1 ELSE 2 END,
  cycle_size DESC,
  cycle_id,
  file_path;
