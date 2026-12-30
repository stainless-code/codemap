WITH {wanted},
files(file_path) AS (SELECT DISTINCT file_path FROM wanted),
offered(file_path, module) AS (
  SELECT file_path, file_path FROM files
  UNION
  SELECT r.to_file, r.from_file
  FROM files f CROSS JOIN re_export_chains r ON r.to_file = f.file_path
),
loaded(module) AS MATERIALIZED (
  SELECT o.module
  FROM (SELECT DISTINCT module FROM offered) o
  WHERE EXISTS (
    SELECT 1 FROM imports i
    CROSS JOIN import_only_files f ON f.path = i.file_path
    WHERE i.resolved_path = o.module)
),
uses AS MATERIALIZED (
  SELECT w.step, u.file_path, u.line_start
  FROM wanted w CROSS JOIN import_only_uses u ON u.symbol_id = w.symbol_id
  WHERE w.file_path IN (
    SELECT o.file_path FROM offered o WHERE o.module IN (SELECT module FROM loaded))
)
SELECT step, file_path, MIN(line_start) AS line_start
FROM uses
GROUP BY step, file_path
ORDER BY step, file_path
