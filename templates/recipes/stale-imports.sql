WITH params(in_file, include_type_only) AS (
  SELECT ?, ?
),
eligible AS (
  SELECT
    isp.*,
    i.line_number AS import_line,
    i.line_text AS line_text,
    p.include_type_only AS include_type_only
  FROM import_specifiers isp
  JOIN imports i ON i.id = isp.import_id
  CROSS JOIN params p
  WHERE i.line_text IS NOT NULL
    AND i.line_end = i.line_number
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
all_unused AS (
  SELECT
    file_path,
    line AS line_start,
    line AS line_end,
    line_text AS before_pattern,
    '' AS after_pattern,
    'import_line' AS location_kind,
    0 AS chain_depth,
    ROW_NUMBER() OVER (PARTITION BY import_id ORDER BY specifier_column_start) AS rn
  FROM enriched
  WHERE is_unused = 1
    AND sib_count > 0
    AND unused_count = sib_count
),
single_unused AS (
  SELECT
    e.*,
    CASE
      WHEN e.kind = 'default' THEN e.specifier_column_start
      WHEN e.prev_named_end IS NOT NULL THEN e.prev_named_end
      WHEN e.next_named_start IS NULL AND e.default_end IS NOT NULL THEN e.default_end
      ELSE e.specifier_column_start
    END AS del_start,
    CASE
      WHEN e.kind = 'default' THEN
        CASE
          WHEN instr(substr(e.line_text, e.specifier_column_end + 1), '{') > 0
          THEN e.specifier_column_end + instr(substr(e.line_text, e.specifier_column_end + 1), '{') - 1
          ELSE e.specifier_column_end
        END
      WHEN e.prev_named_end IS NOT NULL THEN e.specifier_column_end
      WHEN e.next_named_start IS NOT NULL THEN e.next_named_start
      WHEN e.default_end IS NOT NULL THEN
        CASE
          WHEN instr(substr(e.line_text, e.specifier_column_end + 1), '}') > 0
          THEN e.specifier_column_end + instr(substr(e.line_text, e.specifier_column_end + 1), '}') - 1 + 1
          ELSE e.specifier_column_end
        END
      ELSE e.specifier_column_end
    END AS del_end
  FROM enriched e
  WHERE e.is_unused = 1
    AND e.sib_count > 1
    AND e.unused_count = 1
),
single_rows AS (
  SELECT
    file_path,
    line AS line_start,
    line AS line_end,
    line_text AS before_pattern,
    substr(line_text, 1, del_start) || substr(line_text, del_end + 1) AS after_pattern,
    'import_specifier' AS location_kind,
    0 AS chain_depth
  FROM single_unused
  WHERE del_end > del_start
)
SELECT
  file_path,
  line_start,
  line_end,
  before_pattern,
  after_pattern,
  location_kind,
  chain_depth
FROM all_unused
WHERE rn = 1
UNION ALL
SELECT
  file_path,
  line_start,
  line_end,
  before_pattern,
  after_pattern,
  location_kind,
  chain_depth
FROM single_rows
ORDER BY file_path, line_start, before_pattern;
