WITH params(old_source, new_source, in_file) AS (
  SELECT ?, ?, ?
),
import_rows AS (
  SELECT
    i.file_path,
    i.line_number AS line_start,
    i.line_number AS line_end,
    i.source AS before_pattern,
    p.new_source AS after_pattern,
    'import_source' AS location_kind,
    0 AS chain_depth
  FROM imports i
  CROSS JOIN params p
  WHERE i.source = p.old_source
    AND i.file_path NOT IN (SELECT path FROM structure_only_files)
    AND (p.in_file IS NULL OR i.file_path LIKE p.in_file || '%')
),
-- One row per `export … from` statement. An `export` of an imported name has no
-- module of its own: its import changes above.
export_rows AS (
  SELECT DISTINCT
    e.file_path,
    e.statement_line_start AS line_start,
    e.statement_line_start AS line_end,
    e.re_export_source AS before_pattern,
    p.new_source AS after_pattern,
    'export_source' AS location_kind,
    0 AS chain_depth
  FROM exports e
  CROSS JOIN params p
  WHERE e.re_export_source = p.old_source
    AND e.statement_line_start IS NOT NULL
    AND NOT EXISTS (
      SELECT 1
      FROM import_specifiers isp
      WHERE isp.file_path = e.file_path
        AND isp.line = e.local_line
        AND isp.column_start = e.local_column
    )
    AND (p.in_file IS NULL OR e.file_path LIKE p.in_file || '%')
)
SELECT * FROM import_rows
UNION ALL
SELECT * FROM export_rows
ORDER BY file_path, line_start;
