WITH params(target, row_limit) AS (
  SELECT ?, ?
),
platforms(ending) AS (
  VALUES ('.native.'), ('.ios.'), ('.android.'), ('.web.'), ('.windows.'), ('.macos.')
),
-- With React Native, `./menu` also means `menu.ios.ts`, which only `dependencies`
-- has. The import itself leads to the plain file, or to that of another platform.
other_platforms AS MATERIALIZED (
  SELECT d.from_path AS file_path, x.to_path AS path
  FROM params p
  JOIN platforms f ON instr(p.target, f.ending) > 0
  JOIN dependencies d ON d.to_path = p.target
  JOIN dependencies x ON x.from_path = d.from_path AND x.to_path != p.target
   AND substr(x.to_path, 1, instr(p.target, f.ending))
     IN (substr(p.target, 1, instr(p.target, f.ending)),
         substr(p.target, 1, instr(p.target, f.ending) - 1) || '/')
  WHERE NOT EXISTS (
    SELECT 1 FROM imports i WHERE i.file_path = d.from_path AND i.resolved_path = p.target
  )
),
places AS MATERIALIZED (
  SELECT target AS path, NULL AS importer FROM params
  UNION ALL
  SELECT path, file_path FROM other_platforms
),
uses AS (
  SELECT i.file_path, i.kind, i.line_number AS line, s.imported_name AS name
  FROM places p
  CROSS JOIN imports i ON i.resolved_path = p.path AND i.file_path = ifnull(p.importer, i.file_path)
  LEFT JOIN import_specifiers s ON s.import_id = i.id AND s.kind != 'side-effect'
  -- `mod lines;` makes a file a part of its crate, and `use super::*` in it can lead to
  -- the file itself.
  WHERE i.kind != 'mod' AND NOT (i.file_path = p.path AND p.path GLOB '*.rs')
  UNION ALL
  SELECT e.file_path, 're-export', e.line_start, COALESCE(e.re_export_imported_name, e.name)
  FROM places p
  CROSS JOIN exports e ON e.re_export_resolved_path = p.path AND e.is_re_export = 1
   AND e.kind <> 'internal'
   AND e.file_path = ifnull(p.importer, e.file_path)
  UNION ALL
  SELECT d.file_path, iif(d.source_kind = 'type', 'type', 'dynamic'), d.line_start, d.type_taken
  FROM places p
  CROSS JOIN dynamic_imports d ON d.resolved_path = p.path
   AND d.file_path = ifnull(p.importer, d.file_path)
  UNION ALL
  -- The files of a package of Go or Java use each other's names, and nobody imports them.
  SELECT d.from_path, 'package', r.line_start, s.name
  FROM params p
  CROSS JOIN dependencies d ON d.to_path = p.target AND d.kind = 'package'
   AND (p.target GLOB '*.go' OR p.target GLOB '*.java')
  CROSS JOIN symbols s ON s.file_path = d.to_path AND s.scope_local_id = 0 AND s.parent_name IS NULL
  CROSS JOIN "references" r ON r.name = s.name AND r.file_path = d.from_path AND r.kind != 'member'
  UNION ALL
  -- `use a::*` leads to `a`, but its names can be declared here, and `#[macro_use]`
  -- brings macros without a name.
  SELECT r.file_path, 'name', r.line_start, s.name
  FROM params p
  CROSS JOIN symbols s ON s.file_path = p.target
  CROSS JOIN bindings b ON b.resolved_symbol_id = s.id
  CROSS JOIN "references" r ON r.id = b.reference_id
  WHERE p.target GLOB '*.rs' AND r.file_path != p.target AND s.parent_name IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM imports i
      WHERE i.file_path = r.file_path AND i.resolved_path = p.target AND i.kind != 'mod'
    )
)
SELECT
  file_path,
  kind,
  MIN(line) AS line_start,
  GROUP_CONCAT(DISTINCT name) AS names
FROM uses
GROUP BY file_path, kind
ORDER BY file_path, kind
LIMIT (SELECT row_limit FROM params);
