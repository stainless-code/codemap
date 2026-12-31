WITH params(in_file, include_type_only) AS (
  SELECT ?, ?
),
specifiers AS (
  SELECT
    isp.*,
    i.line_number AS statement_line,
    i.line_end AS statement_line_end,
    p.include_type_only AS include_type_only
  FROM import_specifiers isp
  JOIN imports i ON i.id = isp.import_id
  JOIN files f ON f.path = isp.file_path
  CROSS JOIN params p
  WHERE i.line_end IS NOT NULL
    AND (isp.imported_line IS NULL OR isp.imported_line = isp.line)
    AND isp.specifier_column_start IS NOT NULL
    AND isp.specifier_column_end IS NOT NULL
    AND (
      isp.kind IN ('named', 'default')
      OR isp.kind = 'namespace' AND isp.imported_name != isp.local_name AND f.language = 'python'
    )
    AND isp.file_path NOT IN (SELECT path FROM import_only_files)
    AND i.source != '__future__'
    -- `try: import fast` only asks whether it is there.
    AND NOT (f.language = 'python' AND EXISTS (
      SELECT 1 FROM try_catch t
      WHERE t.file_path = isp.file_path AND t.has_catch = 1
        AND i.line_number BETWEEN t.try_line_start AND t.try_line_end
    ))
    AND NOT EXISTS (
      SELECT 1
      FROM import_specifiers other
      WHERE other.import_id = isp.import_id
        AND other.kind NOT IN ('named', 'default')
        AND f.language != 'python'
    )
    AND (COALESCE(p.in_file, '') = '' OR instr(isp.file_path || '/', rtrim(p.in_file, '/') || '/') = 1)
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
            -- `import a.b` also makes `a` known.
            AND (r.name = s.local_name OR instr(s.local_name, r.name || '.') = 1)
            AND r.kind != 'member'
            AND r.line_start NOT BETWEEN s.statement_line AND s.statement_line_end
        )
        AND NOT EXISTS (
          SELECT 1
          FROM exports ex
          WHERE ex.file_path = s.file_path
            AND ex.name = s.local_name
            AND ex.kind <> 'internal'
        )
      THEN 1
      ELSE 0
    END AS is_unused
  FROM specifiers s
),
ordered AS (
  SELECT * FROM marked
  ORDER BY import_id, line, specifier_column_start
),
unused AS (
  SELECT import_id, json_group_array(local_name) AS unused_names
  FROM (
    SELECT import_id, local_name
    FROM marked
    WHERE is_unused = 1
    ORDER BY import_id, local_name
  )
  GROUP BY import_id
),
grouped AS (
  SELECT
    file_path,
    statement_line,
    statement_line_end,
    import_id,
    MAX(source) AS source,
    COUNT(*) AS sib_count,
    SUM(is_unused) AS unused_count,
    json_group_array(
      json_object(
        'name', local_name,
        'kind', kind,
        'start', specifier_column_start,
        'end', specifier_column_end,
        'unused', is_unused
      )
    ) AS edit_payload
  FROM ordered
  GROUP BY import_id
)
SELECT
  g.file_path,
  g.statement_line AS line_start,
  g.statement_line_end AS line_end,
  g.source,
  u.unused_names,
  '[]' AS link_only_names,
  CASE
    WHEN g.statement_line_end > g.statement_line THEN 'statement'
    WHEN g.unused_count = g.sib_count THEN 'line'
    ELSE 'import'
  END AS edit_kind,
  g.edit_payload,
  CASE WHEN g.unused_count = g.sib_count THEN 'import_line' ELSE 'import_specifier' END AS location_kind,
  0 AS chain_depth
FROM grouped g
JOIN unused u ON u.import_id = g.import_id
WHERE g.unused_count > 0
ORDER BY g.file_path, g.statement_line;
