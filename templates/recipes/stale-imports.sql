WITH params(in_file, include_type_only) AS (
  SELECT ?, ?
),
specifiers AS (
  SELECT
    isp.*,
    p.include_type_only AS include_type_only
  FROM import_specifiers isp
  JOIN imports i ON i.id = isp.import_id
  CROSS JOIN params p
  WHERE i.line_end = i.line_number
    AND isp.line = i.line_number
    AND (isp.imported_line IS NULL OR isp.imported_line = isp.line)
    AND isp.specifier_column_start IS NOT NULL
    AND isp.specifier_column_end IS NOT NULL
    AND isp.kind IN ('named', 'default')
    AND NOT EXISTS (
      SELECT 1
      FROM import_specifiers other
      WHERE other.import_id = isp.import_id
        AND other.kind NOT IN ('named', 'default')
    )
    AND (p.in_file IS NULL OR isp.file_path LIKE p.in_file || '%')
),
marked AS (
  SELECT
    s.*,
    CASE
      WHEN s.imported_name != ''
        AND (s.include_type_only != 0 OR s.is_type_only = 0)
        AND NOT EXISTS (
          SELECT 1
          FROM "references" r
          WHERE r.file_path = s.file_path
            AND r.name = s.local_name
            AND r.line_start != s.line
        )
        AND NOT EXISTS (
          SELECT 1
          FROM exports ex
          WHERE ex.file_path = s.file_path
            AND ex.name = s.local_name
        )
      THEN 1
      ELSE 0
    END AS is_unused
  FROM specifiers s
),
grouped AS (
  SELECT
    file_path,
    line,
    import_id,
    COUNT(*) AS sib_count,
    SUM(is_unused) AS unused_count,
    json_group_array(
      json_object(
        'kind', kind,
        'start', specifier_column_start,
        'end', specifier_column_end,
        'unused', is_unused
      )
      ORDER BY specifier_column_start
    ) AS edit_payload
  FROM marked
  GROUP BY import_id, file_path, line
)
SELECT
  file_path,
  line AS line_start,
  line AS line_end,
  CASE WHEN unused_count = sib_count THEN 'line' ELSE 'import' END AS edit_kind,
  edit_payload,
  CASE WHEN unused_count = sib_count THEN 'import_line' ELSE 'import_specifier' END AS location_kind,
  0 AS chain_depth
FROM grouped
WHERE unused_count > 0
ORDER BY file_path, line;
