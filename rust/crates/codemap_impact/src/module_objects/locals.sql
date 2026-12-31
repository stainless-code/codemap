WITH modules(file_path) AS (SELECT value FROM json_each(?)),
behind(from_file, to_file) AS MATERIALIZED (
  SELECT DISTINCT r.from_file, r.to_file
  FROM modules m CROSS JOIN re_export_chains r ON r.from_file = m.file_path
),
-- Once for each file: others may pass on its names in hundreds of places.
own_namespaces(file_path, name, local_name) AS MATERIALIZED (
  SELECT s.file_path, e.name, s.local_name
  FROM (SELECT file_path FROM modules UNION SELECT to_file FROM behind) f
  CROSS JOIN import_specifiers s ON s.kind = 'namespace' AND s.file_path = f.file_path
  {exports_of_specifier}
),
namespaces(file_path, name) AS (
  SELECT o.file_path, o.name
  FROM modules m CROSS JOIN own_namespaces o ON o.file_path = m.file_path
  UNION
  SELECT r.from_file, r.from_name
  FROM behind b
  CROSS JOIN own_namespaces o ON o.file_path = b.to_file
  CROSS JOIN re_export_chains r ON r.to_file = b.to_file
    AND r.to_name IN (o.name, o.local_name) AND r.from_file = b.from_file
  UNION
  SELECT r.from_file, r.from_name
  FROM modules m
  CROSS JOIN re_export_chains r ON r.from_file = m.file_path AND {is_namespace_chain}
),
not_leading_there(file_path, import_id) AS MATERIALIZED (
  SELECT e.file_path, i.id
  FROM package_entries e
  CROSS JOIN imports i ON i.source = {entry_name}
  WHERE e.kind = 'export' AND e.file_path IN (SELECT file_path FROM modules)
    AND NOT EXISTS (
      SELECT 1 FROM imports there
      WHERE there.resolved_path = e.file_path AND there.file_path = i.file_path)
),
imported(module, taken, file_path, line_start, local_name) AS MATERIALIZED (
  SELECT i.resolved_path, '*', s.file_path, s.line, s.local_name
  FROM modules m
  CROSS JOIN imports i ON i.resolved_path = m.file_path
  CROSS JOIN import_specifiers s ON s.import_id = i.id AND s.kind = 'namespace'
  UNION
  SELECT i.resolved_path, s.imported_name, s.file_path, s.line, s.local_name
  FROM namespaces n
  CROSS JOIN import_specifiers s ON s.imported_name = n.name AND s.kind != 'namespace'
  CROSS JOIN imports i ON i.id = s.import_id AND i.resolved_path = n.file_path
  WHERE n.name != 'default'
  UNION
  SELECT i.resolved_path, s.imported_name, s.file_path, s.line, s.local_name
  FROM namespaces n
  CROSS JOIN imports i ON i.resolved_path = n.file_path
  CROSS JOIN import_specifiers s ON s.import_id = i.id AND s.imported_name = n.name
  WHERE n.name = 'default'
  UNION
  SELECT e.file_path, IIF(s.kind = 'namespace', '*', s.imported_name),
         s.file_path, s.line, s.local_name
  FROM not_leading_there e
  CROSS JOIN imports i ON i.id = e.import_id AND i.resolved_path IS NULL
  CROSS JOIN import_specifiers s ON s.import_id = i.id
),
found_loads(module, file_path, line_start, column_start, scope_local_id, source, returned_to) AS (
  SELECT m.file_path, d.file_path, d.line_start, d.column_start, d.scope_local_id, d.source_text,
         d.returned_to
  FROM modules m CROSS JOIN dynamic_imports d ON d.resolved_path = m.file_path
  WHERE d.source_kind != 'type' AND NOT {is_mock} AND {loads_read}
  UNION
  SELECT m.file_path, i.file_path, i.line_number,
         IIF(COUNT(r.id) = 1, MIN(r.column_start), NULL), MIN(r.scope_local_id), NULL, NULL
  FROM modules m
  CROSS JOIN imports i ON i.resolved_path = m.file_path AND i.kind = 'require'
  LEFT JOIN main."references" r ON r.file = (SELECT id FROM file_numbers WHERE path = i.file_path)
    AND r.line_start = i.line_number AND +r.name = 'require'
  GROUP BY i.id
),
loads AS MATERIALIZED (SELECT l.*, {place_of_load} AS place FROM found_loads l),
files_with_loads(file_path) AS MATERIALIZED (SELECT DISTINCT file_path FROM loads),
params AS MATERIALIZED (
  SELECT p.*, {place_of_param} AS place
  FROM files_with_loads f CROSS JOIN symbols p ON p.file_path = f.file_path
  WHERE p.kind = 'param'
),
places(file_path, line_start, place, is_import, may_start) AS (
  SELECT d.file_path, d.line_start, {place_of_import}, 1, 1
  FROM files_with_loads f CROSS JOIN dynamic_imports d ON d.file_path = f.file_path
  UNION ALL
  SELECT r.file_path, r.line_start, NULL, 0, 1
  FROM files_with_loads f CROSS JOIN "references" r ON r.file_path = f.file_path
  WHERE r.name = 'require' AND r.is_write = 0 AND r.kind != 'type'
    AND r.taken_members IS NOT '[]'
  UNION ALL
  SELECT file_path, line_start, place, 0, 0 FROM loads
  UNION ALL
  SELECT file_path, line_start, place, 0, 0 FROM params
),
-- One pass over each file: a search for each load would take the square of them.
imports_before(file_path, place, last, last_above, line_of_load_above) AS MATERIALIZED (
  SELECT DISTINCT file_path, place,
         COALESCE(MAX(IIF(is_import, place, NULL)) OVER before_place, 0),
         COALESCE(MAX(IIF(is_import, place, NULL)) OVER lines_above, 0),
         COALESCE(MAX(IIF(may_start, line_start, NULL)) OVER lines_above, 0)
  FROM places
  WINDOW
    before_place AS (PARTITION BY file_path ORDER BY place
      RANGE BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),
    lines_above AS (PARTITION BY file_path ORDER BY line_start
      RANGE BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING)
),
load_targets AS MATERIALIZED (
  SELECT l.*, t.id AS symbol_id, t.name AS local_name,
         NULLIF(
           {taken_by_load},
           IIF(t.is_exported = 1, '*', NULL)
         ) AS taken
  FROM loads l
  CROSS JOIN imports_before before ON before.file_path = l.file_path
    AND before.place = l.place
  CROSS JOIN "references" w ON w.file_path = l.file_path AND w.is_write = 1
    AND w.line_start BETWEEN before.line_of_load_above AND l.line_start
    AND w.scope_local_id = l.scope_local_id
    AND (w.line_start, w.column_start) < (l.line_start, l.column_start)
  CROSS JOIN bindings b ON b.reference_id = w.id
  CROSS JOIN symbols t ON t.id = b.resolved_symbol_id AND t.kind IN ('const', 'let', 'var')
  WHERE CASE WHEN {is_part_of_load} THEN before.last_above <= {place_of_write}
      -- A default value can be a require, too.
      AND NOT EXISTS (
        SELECT 1 FROM "references" r
        WHERE r.file_path = l.file_path AND +r.name = 'require'
          AND r.line_start BETWEEN w.line_start AND l.line_start
          AND (r.line_start, r.column_start) > (w.line_start, w.column_start)
          AND (r.line_start, r.column_start) < (l.line_start, l.column_start)
          AND (r.line_start < l.line_start OR t.value_type NOT GLOB {is_unclear})
      )
    ELSE (NOT {is_plain} OR l.line_start <= t.line_end)
      AND NOT EXISTS (
        SELECT 1 FROM "references" r
        LEFT JOIN bindings rb ON rb.reference_id = r.id
        LEFT JOIN symbols t ON t.id = rb.resolved_symbol_id
        WHERE r.file_path = l.file_path
          AND r.line_start BETWEEN w.line_start AND l.line_start
          AND (r.line_start, r.column_start) > (w.line_start, w.column_start)
          AND (r.line_start, r.column_start) < (l.line_start, l.column_start)
          AND (r.is_write = 0 OR {is_plain})
          AND r.kind != 'type' AND r.name NOT IN ({test_load_names})
          AND r.taken_members IS NOT '[]'
      )
      AND before.last <= {place_of_write}
      AND 'member' IS NOT (
        SELECT r.kind FROM "references" r
        WHERE r.file_path = l.file_path
          AND r.line_start BETWEEN l.line_start AND max(l.line_start, t.line_end)
          AND (r.line_start, r.column_start) > (l.line_start, l.column_start)
        ORDER BY r.line_start, r.column_start
        LIMIT 1
      )
    END
  UNION
  SELECT l.*, t.id, t.name, {taken_by_load}
  FROM params p
  CROSS JOIN imports_before before ON before.file_path = p.file_path
    AND before.place = p.place
  CROSS JOIN loads l ON l.file_path = p.file_path AND l.place = before.last
    AND l.source = json_extract(p.value_type, '$[0].import')
  CROSS JOIN params t ON t.file_path = p.file_path
    AND t.scope_local_id = p.scope_local_id
),
open_loads AS (
  SELECT l.*
  FROM loads l
  LEFT JOIN load_targets t ON t.file_path = l.file_path
    AND t.line_start = l.line_start AND t.column_start = l.column_start
  GROUP BY l.module, l.file_path, l.line_start, l.column_start
  HAVING COUNT(t.taken) = 0 OR COUNT(t.taken) < COUNT(t.symbol_id)
)
SELECT module, taken, file_path, line_start, local_name, NULL AS local_symbol_id,
       NULL AS default_source, NULL AS column_start
FROM imported
UNION
SELECT module, taken, file_path, line_start, local_name, symbol_id, NULL, NULL
FROM load_targets
WHERE taken IS NOT NULL
UNION
SELECT module, IIF(is_default, 'default', '*'), file_path, line_start, NULL, NULL,
       IIF(is_default, source, NULL), column_start + 1
FROM (SELECT l.*, {loads_default} AS is_default FROM open_loads l)
UNION
SELECT m.file_path, d.type_taken, d.file_path, d.line_start, NULL, NULL,
       d.source_text, d.column_start
FROM modules m CROSS JOIN dynamic_imports d ON d.resolved_path = m.file_path
WHERE d.source_kind = 'type'
UNION
SELECT i.module, i.taken, i.file_path, i.line_start, NULL, NULL, NULL, NULL
FROM imported i CROSS JOIN import_only_files f ON f.path = i.file_path
