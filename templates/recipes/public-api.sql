WITH RECURSIVE params(entry, row_limit) AS (
  SELECT ?, ?
),
walk(file, via_star, depth) AS (
  SELECT f.path, 0, 0 FROM files f, params p WHERE f.path = p.entry
  UNION
  SELECT e.file_path, 0, 0
  FROM package_entries e, params p
  WHERE e.kind = 'export'
    AND e.file_path IS NOT NULL
    AND p.entry = e.package_name || CASE e.subpath WHEN '.' THEN '' ELSE substr(e.subpath, 2) END
  UNION
  SELECT e.re_export_resolved_path, 1, w.depth + 1
  FROM walk w
  JOIN exports e ON e.file_path = w.file
  WHERE e.name = '*' AND e.re_export_resolved_path IS NOT NULL AND w.depth < 20
),
named AS (
  SELECT
    e.name,
    e.kind,
    e.file_path,
    e.line_start,
    e.re_export_source,
    e.re_export_resolved_path,
    ROW_NUMBER() OVER (PARTITION BY e.name ORDER BY w.depth, e.file_path) AS choice
  FROM walk w
  JOIN exports e ON e.file_path = w.file
  WHERE e.name != '*' AND NOT (w.via_star = 1 AND e.name = 'default')
),
unknown AS (
  SELECT DISTINCT '*' AS name, 're-export' AS kind, e.file_path, e.line_start, e.re_export_source
  FROM walk w
  JOIN exports e ON e.file_path = w.file
  WHERE e.name = '*' AND e.re_export_resolved_path IS NULL
),
found AS (
  SELECT
    n.name,
    COALESCE(d.kind, n.kind) AS kind,
    COALESCE(d.file_path, n.re_export_resolved_path, n.file_path) AS file_path,
    COALESCE(d.line_start, n.line_start) AS line_start,
    n.re_export_source
  FROM named n
  LEFT JOIN re_export_chains r
    ON r.from_file = n.file_path AND r.from_name = n.name AND r.truncated = 0
  LEFT JOIN exports d
    ON d.id = (
      SELECT x.id FROM exports x
      WHERE x.file_path = r.to_file AND x.is_re_export = 0
        -- `export default Name` is listed as `default`, the chain says `Name`.
        AND (x.name = r.to_name OR x.re_export_imported_name = r.to_name)
      ORDER BY x.kind = 'type', x.id
      LIMIT 1
    )
  WHERE n.choice = 1
  UNION ALL
  SELECT name, kind, file_path, line_start, re_export_source FROM unknown
)
SELECT name, kind, file_path, line_start, re_export_source
FROM found
ORDER BY name, file_path
LIMIT (SELECT row_limit FROM params);
