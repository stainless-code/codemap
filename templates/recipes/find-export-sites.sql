WITH params(wanted) AS (SELECT ?),
sites AS (
  SELECT
    e.file_path,
    e.name,
    e.kind,
    e.is_default,
    e.is_re_export,
    e.re_export_source,
    e.re_export_imported_name,
    c.to_file,
    c.to_name,
    c.truncated,
    e.line_start,
    e.line_end,
    e.column_start,
    e.column_end
  FROM exports e
  CROSS JOIN params p
  LEFT JOIN re_export_chains c
    ON c.from_file = e.file_path AND c.from_name = e.name
  WHERE e.kind <> 'internal'
    AND (
      e.name = p.wanted
      OR (
        p.wanted <> 'default'
        AND (e.re_export_imported_name = p.wanted OR c.to_name = p.wanted)
      )
    )
  UNION ALL
  -- `export * from` has no row per name: list it under each name it passes on.
  SELECT
    e.file_path,
    c.from_name,
    e.kind,
    0,
    1,
    e.re_export_source,
    c.from_name,
    c.to_file,
    c.to_name,
    c.truncated,
    e.line_start,
    e.line_end,
    e.column_start,
    e.column_end
  FROM re_export_chains c
  CROSS JOIN params p
  JOIN exports e ON e.file_path = c.from_file AND e.name = '*'
  WHERE c.from_name <> '*'
    AND (
      c.from_name = p.wanted
      OR (p.wanted <> 'default' AND c.to_name = p.wanted)
    )
    AND NOT EXISTS (
      SELECT 1
      FROM exports own
      WHERE own.file_path = c.from_file AND own.name = c.from_name
    )
    AND (
      EXISTS (
        SELECT 1
        FROM re_export_chains t
        WHERE t.from_file = e.re_export_resolved_path
          AND t.from_name = c.from_name
          AND t.to_file = c.to_file
          AND t.to_name = c.to_name
      )
      OR EXISTS (
        SELECT 1
        FROM exports t
        WHERE t.file_path = e.re_export_resolved_path
          AND t.file_path = c.to_file
          AND t.name = c.from_name
          AND t.is_re_export = 0
          AND (
            t.re_export_imported_name = c.to_name
            OR (t.re_export_imported_name IS NULL AND t.name = c.to_name)
          )
      )
    )
)
SELECT
  file_path,
  name,
  kind,
  is_default,
  is_re_export,
  re_export_source,
  re_export_imported_name,
  to_file,
  to_name,
  truncated,
  line_start,
  line_end,
  column_start,
  column_end
FROM sites
ORDER BY file_path, line_start, column_start, name;
