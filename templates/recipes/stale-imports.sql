WITH params(in_file, include_type_only) AS (
  SELECT ?, ?
),
eligible AS (
  SELECT
    isp.*,
    i.line_number AS import_line,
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
    e.*,
    CASE
      WHEN e.imported_name != ''
        AND (e.include_type_only != 0 OR e.is_type_only = 0)
        AND NOT EXISTS (
          SELECT 1
          FROM "references" r
          WHERE r.file_path = e.file_path
            AND r.name = e.local_name
            AND r.line_start != e.line
        )
        AND NOT EXISTS (
          SELECT 1
          FROM exports ex
          WHERE ex.file_path = e.file_path
            AND ex.name = e.local_name
        )
      THEN 1
      ELSE 0
    END AS is_unused
  FROM eligible e
),
stats AS (
  SELECT
    m.*,
    COUNT(*) OVER (PARTITION BY import_id) AS sib_count,
    SUM(is_unused) OVER (PARTITION BY import_id) AS unused_count
  FROM marked m
),
enriched AS (
  SELECT
    s.*,
    (
      SELECT p.specifier_column_end
      FROM stats p
      WHERE p.import_id = s.import_id
        AND p.kind = 'named'
        AND p.specifier_column_start < s.specifier_column_start
      ORDER BY p.specifier_column_start DESC
      LIMIT 1
    ) AS prev_named_end,
    (
      SELECT n.specifier_column_start
      FROM stats n
      WHERE n.import_id = s.import_id
        AND n.kind = 'named'
        AND n.specifier_column_start > s.specifier_column_start
      ORDER BY n.specifier_column_start ASC
      LIMIT 1
    ) AS next_named_start,
    (
      SELECT MAX(d.specifier_column_end)
      FROM stats d
      WHERE d.import_id = s.import_id
        AND d.kind = 'default'
    ) AS default_end
  FROM stats s
),
edit_rows AS (
  SELECT
    file_path,
    line AS line_start,
    line AS line_end,
    'line' AS edit_kind,
    NULL AS edit_which,
    NULL AS edit_column_start,
    NULL AS edit_column_end,
    NULL AS edit_prev_end,
    NULL AS edit_next_start,
    NULL AS edit_default_end,
    'import_line' AS location_kind,
    0 AS chain_depth,
    ROW_NUMBER() OVER (PARTITION BY import_id ORDER BY specifier_column_start) AS rn
  FROM enriched
  WHERE is_unused = 1
    AND sib_count > 0
    AND unused_count = sib_count
  UNION ALL
  SELECT
    file_path,
    line AS line_start,
    line AS line_end,
    'import' AS edit_kind,
    kind AS edit_which,
    specifier_column_start AS edit_column_start,
    specifier_column_end AS edit_column_end,
    prev_named_end AS edit_prev_end,
    next_named_start AS edit_next_start,
    default_end AS edit_default_end,
    'import_specifier' AS location_kind,
    0 AS chain_depth,
    1 AS rn
  FROM enriched
  WHERE is_unused = 1
    AND sib_count > 1
    AND unused_count = 1
)
SELECT
  file_path,
  line_start,
  line_end,
  edit_kind,
  edit_which,
  edit_column_start,
  edit_column_end,
  edit_prev_end,
  edit_next_start,
  edit_default_end,
  location_kind,
  chain_depth
FROM edit_rows
WHERE rn = 1
ORDER BY file_path, line_start, COALESCE(edit_column_start, 0), location_kind;
