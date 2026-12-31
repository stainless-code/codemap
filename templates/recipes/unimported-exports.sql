-- Exports that no import takes, also not through barrels, with what may use them
-- after all.
WITH RECURSIVE params(path_prefix, row_limit, include_known_uses, count_test_imports, file_path, include_uncertain) AS (
  SELECT ?, ?, ?, ?, ?, ?
),
-- What they import comes from no package.json.
other_languages AS MATERIALIZED (
  SELECT path FROM files WHERE language IN ('python', 'go', 'rust')
),
ignored_files AS MATERIALIZED (
  SELECT t.path FROM params p CROSS JOIN test_files t WHERE p.count_test_imports = 0
),
entry_files AS MATERIALIZED (
  SELECT path FROM framework_entry_files
),
platforms(ending) AS (
  VALUES ('.native.'), ('.ios.'), ('.android.'), ('.web.'), ('.windows.'), ('.macos.')
),
-- With React Native, `./menu` also means `menu.ios.ts`, which only `dependencies` has.
platform_files AS MATERIALIZED (
  SELECT d.from_path AS file_path, f.path,
    substr(f.path, 1, instr(f.path, p.ending) - 1) AS stem
  FROM platforms p
  CROSS JOIN files f ON instr(f.path, p.ending) > 0
  CROSS JOIN dependencies d ON d.to_path = f.path
  WHERE NOT EXISTS (
    SELECT 1 FROM imports i WHERE i.file_path = d.from_path AND i.resolved_path = f.path
  )
),
plain_re_exports AS MATERIALIZED (
  SELECT file_path, name, re_export_resolved_path AS source_path,
    COALESCE(re_export_imported_name, '*') AS source_name
  FROM exports
  WHERE is_re_export = 1 AND re_export_resolved_path IS NOT NULL
    -- A module that a file of Python has loaded for itself.
    AND (kind <> 'internal' OR re_export_imported_name IS NOT NULL)
  UNION ALL
  -- `import * as x` and `export { x }`
  SELECT e.file_path, e.name, i.resolved_path, '*'
  FROM import_specifiers s
  JOIN imports i ON i.id = s.import_id AND i.resolved_path IS NOT NULL
  JOIN exports e ON e.file_path = s.file_path AND e.is_re_export = 0
   AND COALESCE(e.re_export_imported_name, e.name) = s.local_name
  WHERE s.kind = 'namespace'
),
re_exports AS MATERIALIZED (
  SELECT * FROM plain_re_exports
  UNION
  SELECT x.file_path, x.name, p.path, x.source_name
  FROM platform_files p
  CROSS JOIN plain_re_exports x ON x.file_path = p.file_path
   AND substr(x.source_path, 1, length(p.stem) + 1) IN (p.stem || '.', p.stem || '/')
),
-- `import { x }` and `export { x }`, with no other use of `x` in the file. Such
-- an import reads `x` only if somebody reads the export.
passed_on AS MATERIALIZED (
  SELECT s.id
  FROM exports e
  JOIN import_specifiers s
    ON s.file_path = e.file_path AND s.line = e.local_line AND s.column_start = e.local_column
  WHERE e.is_re_export = 1
    -- An import that a module of Python only has for itself.
    AND e.kind <> 'internal'
    AND NOT EXISTS (
      SELECT 1 FROM "references" r
      WHERE r.file_path = s.file_path
        AND r.name = s.local_name
        AND (r.line_start, r.column_start) NOT IN (
          (s.line, s.column_start), (e.line_start, e.column_start)
        )
    )
),
-- The `helper.d.ts` beside a `helper.js`.
declarations(path, script) AS MATERIALIZED (
  SELECT d.path, s.path
  FROM files d
  CROSS JOIN files s ON s.path IN (
    substr(d.path, 1, length(d.path) - 5) || '.js', substr(d.path, 1, length(d.path) - 5) || '.jsx',
    substr(d.path, 1, length(d.path) - 6) || '.mjs', substr(d.path, 1, length(d.path) - 6) || '.cjs'
  )
  WHERE d.path GLOB '*.d.ts' OR d.path GLOB '*.d.[mc]ts'
),
-- Nobody imports them. What loads such a file by its name can read all of it,
-- except that a test tool reads nothing.
unread_files AS MATERIALIZED (
  SELECT f.path FROM files f
  WHERE NOT EXISTS (
      SELECT 1 FROM dependencies d WHERE d.to_path = f.path AND d.from_path != f.path
    )
    AND NOT EXISTS (SELECT 1 FROM test_suites t WHERE t.file_path = f.path)
    -- `import("./types")` in a comment of JavaScript is no import to `dependencies`.
    AND f.path NOT IN (SELECT module FROM module_object_uses WHERE file_path != module)
    AND f.path NOT IN (
      SELECT d.path FROM declarations d CROSS JOIN dependencies i ON i.to_path = d.script
    )
    AND f.path NOT IN (SELECT path FROM other_languages)
),
-- Who reads a name of a file, also through barrels. The name '*' is all of them.
-- `place` is where nobody can tell which names are read.
reads(path, name, reader, place) AS (
  SELECT i.resolved_path, s.imported_name, 'import', NULL
  FROM imports i
  CROSS JOIN import_specifiers s ON s.import_id = i.id
  WHERE i.resolved_path IS NOT NULL
    AND s.kind IN ('named', 'default')
    AND s.id NOT IN (SELECT id FROM passed_on)
    AND i.file_path NOT IN (SELECT path FROM ignored_files)
  UNION
  -- `from tools import *` in Python: the names that the file then uses.
  SELECT s.file_path, s.name, 'import', NULL
  FROM (
    SELECT DISTINCT file_path FROM import_specifiers
    WHERE imported_name = '*' AND local_name = '*'
  ) f
  CROSS JOIN "references" r ON r.file_path = f.file_path
  CROSS JOIN bindings b ON b.reference_id = r.id
  CROSS JOIN symbols s ON s.id = b.resolved_symbol_id AND s.file_path != f.file_path
  WHERE f.file_path NOT IN (SELECT path FROM ignored_files)
  UNION
  -- `package.module.name` in Python, where something else has loaded the module.
  SELECT f.path, '*', 'whole object', u.file_path || ':' || u.line_start
  FROM other_languages p
  CROSS JOIN module_object_uses u ON u.module = p.path AND u.name <> '*'
  CROSS JOIN files f ON f.path IN (
    substr(p.path, 1, length(p.path) - 11) || u.name || '.py',
    substr(p.path, 1, length(p.path) - 11) || u.name || '/__init__.py'
  )
  WHERE p.path GLOB '*__init__.py'
    AND u.file_path NOT IN (SELECT path FROM ignored_files)
    AND NOT EXISTS (SELECT 1 FROM exports e WHERE e.file_path = p.path AND e.name = u.name)
  UNION
  -- A test of pytest gets a fixture by the name of a parameter.
  SELECT s.file_path, s.name, 'import', NULL
  FROM other_languages f
  CROSS JOIN calls c ON c.file_path = f.path AND c.provenance = 'fixture'
  CROSS JOIN symbols s ON s.id = c.callee_symbol_id
  WHERE f.path NOT IN (SELECT path FROM ignored_files)
  UNION
  SELECT module, name, 'import', NULL
  FROM module_object_uses
  WHERE name != '*' AND file_path NOT IN (SELECT path FROM ignored_files)
  UNION
  -- An object that is handed on whole holds the values, not the types.
  SELECT module, '*', reader, MIN(file_path || ':' || line_start)
  FROM (
    SELECT *, iif(file_path IN (SELECT path FROM import_only_files), 'component', 'whole object') AS reader
    FROM module_object_uses
    WHERE name = '*' AND file_path NOT IN (SELECT path FROM ignored_files)
  )
  GROUP BY module, reader
  UNION
  SELECT p.path, s.imported_name, 'import', NULL
  FROM platform_files p
  CROSS JOIN imports i ON i.file_path = p.file_path
   AND substr(i.resolved_path, 1, length(p.stem) + 1) IN (p.stem || '.', p.stem || '/')
  CROSS JOIN import_specifiers s ON s.import_id = i.id
  WHERE s.kind IN ('named', 'default')
    AND s.id NOT IN (SELECT id FROM passed_on)
    AND p.file_path NOT IN (SELECT path FROM ignored_files)
  UNION
  SELECT p.path, m.name,
    CASE
      WHEN m.name != '*' THEN 'import'
      WHEN m.file_path IN (SELECT path FROM import_only_files) THEN 'component'
      ELSE 'whole object'
    END,
    iif(m.name = '*', m.file_path || ':' || m.line_start, NULL)
  FROM platform_files p
  CROSS JOIN module_object_uses m ON m.file_path = p.file_path
   AND substr(m.module, 1, length(p.stem) + 1) IN (p.stem || '.', p.stem || '/')
  WHERE m.file_path NOT IN (SELECT path FROM ignored_files)
  UNION
  SELECT file_path, '*', iif(is_private, 'private package', 'public package'), NULL
  FROM package_entries
  WHERE kind = 'export' AND file_path IS NOT NULL
  UNION
  -- In Python, whoever starts a file reads none of its names.
  SELECT path, '*', 'entry file', NULL FROM entry_files
  WHERE path NOT IN (SELECT path FROM other_languages)
  UNION
  SELECT e.file_path, '*', 'unread file', e.file_path || ':' || MIN(e.line_start)
  FROM exports e
  WHERE e.is_re_export = 1 AND e.file_path IN (SELECT path FROM unread_files)
  GROUP BY e.file_path
  UNION
  SELECT d.path, r.name, r.reader, r.place
  FROM reads r CROSS JOIN declarations d ON d.script = r.path
  UNION
  SELECT x.source_path, x.source_name, r.reader, r.place
  FROM reads r
  CROSS JOIN re_exports x ON x.file_path = r.path AND x.name = r.name
   -- module_object_uses says what an import takes from `export * as x`.
   AND (r.reader != 'import' OR r.name = '*' OR x.source_name != '*')
  UNION
  SELECT x.source_path, x.source_name, r.reader, r.place
  FROM reads r
  CROSS JOIN re_exports x ON x.file_path = r.path AND x.name != '*'
  WHERE r.name = '*'
  UNION
  SELECT x.source_path, r.name, r.reader, r.place
  FROM reads r
  CROSS JOIN re_exports x ON x.file_path = r.path AND x.name = '*'
  WHERE r.name != '*' AND EXISTS (
    SELECT 1 FROM exports o
    WHERE o.name IN (r.name, '*') AND o.file_path = x.source_path
  )
),
read_exports(id, reader, place) AS MATERIALIZED (
  SELECT id, reader, place
  FROM (
    SELECT e.id, e.is_type_only, r.reader, r.place
    FROM reads r
    CROSS JOIN exports e ON e.file_path = r.path AND e.name = r.name
    UNION ALL
    SELECT e.id, e.is_type_only, r.reader, r.place
    FROM reads r
    CROSS JOIN exports e ON e.file_path = r.path
    WHERE r.name = '*'
    UNION ALL
    SELECT e.id, e.is_type_only, r.reader, r.place
    FROM reads r
    CROSS JOIN exports e ON e.file_path = r.path AND e.name = '*'
    WHERE NOT EXISTS (SELECT 1 FROM exports o WHERE o.file_path = r.path AND o.name = r.name)
  )
  WHERE reader != 'whole object' OR is_type_only = 0
),
unimported AS (
  -- File-scope suppressions only — `exports` has no line_number column.
  SELECT
    e.id,
    e.name,
    e.kind,
    e.file_path,
    e.is_default,
    e.re_export_source,
    e.is_re_export,
    COALESCE(e.re_export_imported_name, e.name) AS local_name
  FROM exports e
  CROSS JOIN params p
  LEFT JOIN suppressions s
    ON s.file_path = e.file_path
   AND s.recipe_id = 'unimported-exports'
   AND s.line_number = 0
  WHERE e.id NOT IN (SELECT id FROM read_exports WHERE reader = 'import')
    AND e.kind <> 'internal'
    AND NOT (e.name = '*' AND e.file_path IN (SELECT path FROM other_languages))
    -- Declarations of Python for code in another file.
    AND e.file_path NOT GLOB '*.pyi'
    AND e.file_path NOT IN (SELECT path FROM ignored_files)
    AND s.id IS NULL
    AND substr(e.file_path, 1, length(p.path_prefix)) = p.path_prefix
    AND p.file_path IN ('', e.file_path)
),
outside_readers AS MATERIALIZED (
  SELECT id,
    CASE
      WHEN MAX(reader = 'public package') THEN 'public package'
      WHEN MAX(reader = 'entry file') THEN 'entry file'
      ELSE 'private package'
    END AS exported_by
  FROM read_exports
  WHERE reader IN ('public package', 'entry file', 'private package')
  GROUP BY id
),
-- With one MIN, SQLite takes the other column from the same row.
unclear_readers AS MATERIALIZED (
  SELECT id, reader,
    MIN(CASE reader WHEN 'component' THEN 1 WHEN 'whole object' THEN 2 ELSE 3 END || place), place
  FROM read_exports
  WHERE place IS NOT NULL
  GROUP BY id
),
-- `import(`./pages/${name}.ts`)`
computed_paths AS MATERIALIZED (
  SELECT DISTINCT file_path || ':' || line_start AS place
  FROM dynamic_imports
  WHERE source_kind IN ('template', 'expression', 'pattern')
),
-- `import(path)`, and nobody knows the path.
open_loads AS MATERIALIZED (
  SELECT MIN(d.file_path || ':' || d.line_start) AS place
  FROM dynamic_imports d
  CROSS JOIN files f ON f.path = d.file_path AND f.language NOT IN ('python', 'go', 'rust')
  WHERE d.source_kind = 'expression' AND d.resolved_path IS NULL
    AND (d.file_path, d.line_start) NOT IN (SELECT file_path, line_start FROM module_object_uses)
),
-- What the file with such a load then takes from any object: `loaded.serve`.
asked_for AS MATERIALIZED (
  SELECT r.name, MIN(l.place) AS place
  FROM (
    SELECT d.file_path, MIN(d.file_path || ':' || d.line_start) AS place
    FROM dynamic_imports d
    CROSS JOIN files f ON f.path = d.file_path AND f.language NOT IN ('python', 'go', 'rust')
    WHERE d.source_kind = 'expression' AND d.resolved_path IS NULL
      AND (d.file_path, d.line_start) NOT IN (SELECT file_path, line_start FROM module_object_uses)
    GROUP BY d.file_path
  ) l
  CROSS JOIN "references" r ON r.file_path = l.file_path AND r.kind = 'member'
  GROUP BY r.name
),
marked AS MATERIALIZED (
  SELECT
    u.*,
    (
      SELECT MIN(r.line_start)
      FROM symbols s
      -- Few uses lead to one name, but a file has many references.
      CROSS JOIN bindings b ON b.resolved_symbol_id = s.id
      CROSS JOIN "references" r ON r.id = b.reference_id
      WHERE s.file_path = u.file_path
        AND u.is_re_export = 0
        AND s.name = u.local_name
        AND s.parent_name IS NULL
        AND r.file_path = s.file_path
        AND r.is_write = 0
        AND r.line_start NOT BETWEEN s.line_start AND s.line_end
        AND NOT EXISTS (
          SELECT 1 FROM exports e
          WHERE e.file_path = r.file_path
            AND e.is_re_export = 0
            AND (
              (e.local_line = r.line_start AND e.local_column = r.column_start)
              OR (e.line_start = r.line_start AND e.column_start = r.column_start)
            )
        )
    ) AS own_use,
    o.exported_by,
    u.file_path IN (SELECT path FROM other_languages) AS is_other_language,
    h.reader AS unclear_reader,
    h.place AS unclear_place,
    c.used AS uncertain,
    c.why AS uncertain_why,
    c.seen_at AS uncertain_at
  FROM unimported u
  LEFT JOIN outside_readers o ON o.id = u.id
  LEFT JOIN unclear_readers h ON h.id = u.id
  LEFT JOIN uncertain_uses c ON c.file_path = u.file_path AND c.name = u.name
),
judged AS MATERIALIZED (
  SELECT *,
    CASE
      WHEN uncertain = 'unknown' THEN uncertain_why
      WHEN NOT is_other_language AND exported_by IN ('public package', 'entry file')
      THEN 'called_from_outside'
      WHEN unclear_reader = 'component' THEN 'not_followed'
      WHEN unclear_reader = 'whole object'
      THEN iif(unclear_place IN (SELECT place FROM computed_paths), 'loaded_by_computed_name', 'handed_on')
      WHEN uncertain IS NOT NULL THEN uncertain_why
      WHEN file_path IN (SELECT path FROM unread_files) THEN 'file_not_imported'
      WHEN unclear_reader = 'unread file' THEN 'passed_on'
      WHEN (same_names > 2 AND open_load IS NOT NULL OR asked_at IS NOT NULL) AND is_re_export = 0 THEN 'loaded_by_computed_name'
      WHEN own_use THEN 'only_in_own_file'
      ELSE 'no_use_found'
    END AS why
  FROM (
    SELECT marked.*, asked_for.place AS asked_at, open_loads.place AS open_load,
      -- `serve` in fifteen files `serve.ts` is there for something that knows the names.
      COUNT(*) OVER (
        PARTITION BY marked.name, replace(file_path, rtrim(file_path, replace(file_path, '/', '')), '')
      ) AS same_names
    FROM marked CROSS JOIN open_loads LEFT JOIN asked_for ON asked_for.name = marked.name
  )
),
ranked AS MATERIALIZED (
  SELECT *,
    CASE
      WHEN why = 'no_use_found' THEN 0
      WHEN why = 'only_in_own_file' THEN 1
      WHEN why = uncertain_why THEN iif(uncertain = 'possibly', 2, 3)
      WHEN why IN ('file_not_imported', 'passed_on') THEN 2
      WHEN why = 'loaded_by_computed_name' AND unclear_reader IS NOT 'whole object' THEN 2
      ELSE 3
    END AS rank
  FROM judged
)
SELECT
  r.name,
  r.kind,
  r.file_path,
  CASE r.rank WHEN 2 THEN 'possibly' WHEN 3 THEN 'unknown' ELSE 'no' END AS used,
  r.why,
  CASE
    WHEN r.why = r.uncertain_why THEN r.uncertain_at
    WHEN r.why = 'only_in_own_file' THEN r.file_path || ':' || r.own_use
    WHEN r.why = 'loaded_by_computed_name' AND r.rank = 2 THEN ifnull(r.asked_at, r.open_load)
    WHEN r.why IN ('handed_on', 'loaded_by_computed_name', 'not_followed', 'passed_on') THEN r.unclear_place
  END AS seen_at,
  r.exported_by,
  r.is_default,
  r.re_export_source
FROM ranked r
CROSS JOIN params p
WHERE (p.include_uncertain = 1 OR r.rank < 2)
  AND (p.include_known_uses = 1 OR r.rank != 1)
ORDER BY r.rank, r.file_path, r.name, r.re_export_source
LIMIT (SELECT row_limit FROM params)
