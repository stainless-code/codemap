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
-- `import { x }` and `export { x }`, with no other use of `x` in the file. That is
-- the same as `export { x } from`.
passed_on AS MATERIALIZED (
  SELECT s.id
  FROM exports e
  JOIN import_specifiers s
    ON s.file_path = e.file_path
   -- In `import { x as local }`, the export knows where `x` is.
   AND ifnull(s.imported_line, s.line) = e.local_line
   AND ifnull(s.imported_column, s.column_start) = e.local_column
  WHERE e.is_re_export = 1
    -- An import that a module of Python only has for itself.
    AND e.kind <> 'internal'
    AND NOT EXISTS (
      SELECT 1 FROM "references" r
      WHERE r.file_path = s.file_path
        AND r.name = s.local_name
        AND (r.line_start, r.column_start) NOT IN (
          (s.line, s.column_start), (e.line_start, e.column_start),
          -- `export { local as name }`
          (e.line_start, e.column_start - length(s.local_name || ' as '))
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
    AND f.path NOT GLOB '*.test.*' AND f.path NOT GLOB '*.spec.*'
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
  -- A test of pytest gets a fixture by the name of a parameter. The `+` keeps
  -- SQLite from looking through the fixtures of all files for each file.
  SELECT s.file_path, s.name, 'import', NULL
  FROM other_languages f
  CROSS JOIN calls c ON c.file_path = f.path AND +c.provenance = 'fixture'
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
  -- `import text from "./a.ts" with { type: "text" }`, or a module of Node: what is
  -- no export of the file is all of it.
  SELECT i.resolved_path, '*', 'whole object', i.file_path || ':' || i.line_number
  FROM import_specifiers s
  CROSS JOIN imports i ON i.id = s.import_id AND i.resolved_path IS NOT NULL
  WHERE s.kind = 'default'
    AND i.file_path NOT IN (SELECT path FROM ignored_files)
    AND i.resolved_path NOT IN (SELECT file_path FROM exports WHERE name IN ('default', '*'))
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
  -- `export { x } from`, or `import { x }` and `export { x }`: it needs `x`, also
  -- if nobody takes it from there.
  SELECT re_export_resolved_path, re_export_imported_name, 'passed on',
    MIN(file_path || ':' || line_start)
  FROM exports
  WHERE is_re_export = 1 AND kind <> 'internal'
    AND re_export_resolved_path IS NOT NULL AND re_export_imported_name IS NOT NULL
    AND file_path NOT IN (SELECT path FROM ignored_files)
    AND file_path NOT IN (SELECT path FROM other_languages)
  GROUP BY re_export_resolved_path, re_export_imported_name
  UNION
  SELECT d.path, r.name, r.reader, r.place
  FROM reads r CROSS JOIN declarations d ON d.script = r.path
  UNION
  SELECT x.source_path, x.source_name, r.reader, r.place
  FROM reads r
  CROSS JOIN re_exports x ON x.file_path = r.path AND x.name = r.name
   -- module_object_uses says what an import takes from `export * as x`.
   AND (r.reader NOT IN ('import', 'passed on') OR r.name = '*' OR x.source_name != '*')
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
-- One row for each export that something may read. SQLite expands `reads` again
-- for each place that names it, and some versions stop at 1,000 subqueries.
readers AS MATERIALIZED (
  SELECT e.id,
    MAX(r.reader = 'import') AS is_imported,
    CASE
      WHEN MAX(r.reader = 'public package') THEN 'public package'
      WHEN MAX(r.reader = 'entry file') THEN 'entry file'
      WHEN MAX(r.reader = 'private package') THEN 'private package'
    END AS exported_by,
    -- The strongest reason has the lowest number.
    MIN(CASE r.reader WHEN 'component' THEN 1 WHEN 'whole object' THEN 2 ELSE 3 END || r.place) AS unclear
  FROM reads r
  CROSS JOIN exports e ON e.file_path = r.path AND (
    r.name IN (e.name, '*')
    OR e.name = '*' AND NOT EXISTS (
      SELECT 1 FROM exports o WHERE o.file_path = r.path AND o.name = r.name
    )
  )
  WHERE r.reader != 'whole object' OR e.is_type_only = 0
  GROUP BY e.id
),
unimported AS (
  -- Only comments for the whole file count.
  SELECT
    e.id,
    e.name,
    e.kind,
    e.file_path,
    e.line_start,
    e.is_default,
    e.re_export_source,
    e.is_re_export,
    e.is_type_only,
    COALESCE(e.re_export_imported_name, e.name) AS local_name,
    d.exported_by,
    CASE substr(d.unclear, 1, 1) WHEN '1' THEN 'component' WHEN '2' THEN 'whole object' WHEN '3' THEN 'passed on' END
      AS unclear_reader,
    substr(d.unclear, 2) AS unclear_place
  FROM exports e
  CROSS JOIN params p
  LEFT JOIN readers d ON d.id = e.id
  LEFT JOIN suppressions s
    ON s.file_path = e.file_path
   AND s.recipe_id = 'unimported-exports'
   AND s.line_number = 0
  WHERE ifnull(d.is_imported, 0) = 0
    AND (
      e.kind <> 'internal'
      -- `_limit = 3` in Python, which is only for its own file
      OR e.is_re_export = 0 AND e.name GLOB '_[^_]*' AND e.file_path GLOB '*.py'
    )
    AND NOT (e.name = '*' AND e.file_path IN (SELECT path FROM other_languages))
    -- Declarations of Python for code in another file.
    AND e.file_path NOT GLOB '*.pyi'
    AND e.file_path NOT IN (SELECT path FROM structure_only_files)
    -- Of Go, nobody has compared this list yet.
    AND e.file_path NOT GLOB '*.go'
    AND e.file_path NOT IN (SELECT path FROM ignored_files)
    AND s.id IS NULL
    AND substr(e.file_path, 1, length(p.path_prefix)) = p.path_prefix
    AND p.file_path IN ('', e.file_path)
),
-- `import(`./pages/${name}.ts`)`
computed_paths AS MATERIALIZED (
  SELECT DISTINCT file_path || ':' || line_start AS place
  FROM dynamic_imports
  WHERE source_kind IN ('template', 'expression', 'pattern')
),
-- `import(path)`, and nobody knows the path. It can lead to files of its package.
open_loads AS MATERIALIZED (
  SELECT d.file_path, MIN(d.file_path || ':' || d.line_start) AS place,
    ifnull((
      SELECT substr(p.path, 1, length(p.path) - length('package.json'))
      FROM files p
      WHERE '/' || p.path GLOB '*/package.json'
        AND substr(d.file_path, 1, length(p.path) - length('package.json'))
          = substr(p.path, 1, length(p.path) - length('package.json'))
      ORDER BY length(p.path) DESC
      LIMIT 1
    ), '') AS folder
  FROM dynamic_imports d
  CROSS JOIN files f ON f.path = d.file_path AND f.language NOT IN ('python', 'go', 'rust')
  WHERE d.source_kind = 'expression' AND d.resolved_path IS NULL
    AND (d.file_path, d.line_start) NOT IN (SELECT file_path, line_start FROM module_object_uses)
  GROUP BY d.file_path
),
-- What the file with such a load then takes from any object: `loaded.serve`.
asked_for AS MATERIALIZED (
  SELECT DISTINCT r.name, l.folder, l.place
  FROM open_loads l
  CROSS JOIN "references" r ON r.file_path = l.file_path AND r.kind = 'member'
),
marked AS MATERIALIZED (
  SELECT
    u.*,
    coalesce((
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
        -- `global _lock` and `_lock = open(path)` in a function of Python keep it alive.
        AND (r.is_write = 0 OR r.scope_local_id > 0 AND u.file_path GLOB '*.py')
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
    ), (
      -- The decorator of a class gets it.
      SELECT MIN(d.line) FROM symbols s
      CROSS JOIN decorators d ON d.target_symbol_id = s.id
      WHERE s.file_path = u.file_path AND s.name = u.local_name AND s.kind = 'class'
        AND s.parent_name IS NULL AND u.is_re_export = 0
    ), (
      -- `_, width = size()` in Python: the one that is used needs the others.
      SELECT MIN(r.line_start)
      FROM symbols s
      CROSS JOIN symbols o ON o.file_path = s.file_path AND o.line_start = s.line_start
        AND o.name <> s.name AND o.kind IN ('const', 'var') AND o.scope_local_id = 0
      CROSS JOIN bindings b ON b.resolved_symbol_id = o.id
      CROSS JOIN "references" r ON r.id = b.reference_id AND r.is_write = 0
      WHERE s.file_path = u.file_path AND s.name = u.local_name AND s.kind IN ('const', 'var')
        AND s.scope_local_id = 0 AND u.file_path GLOB '*.py'
    )) AS own_use,
    u.file_path IN (SELECT path FROM other_languages) AS is_other_language,
    -- In Python, the line in `__all__` is what `export` is in TypeScript.
    EXISTS (
      SELECT 1 FROM symbols a
      WHERE a.file_path = u.file_path AND a.name = '__all__' AND a.scope_local_id = 0
        -- SQLite may read this before the lines above.
        AND u.name IN (
          SELECT value FROM json_each(iif(a.name = '__all__' AND json_valid(a.value), a.value, '[]'))
        )
    ) AS is_in_all,
    c.used AS uncertain,
    c.why AS uncertain_why,
    c.seen_at AS uncertain_at
  FROM unimported u
  LEFT JOIN uncertain_uses c ON c.file_path = u.file_path AND c.name IN (u.name, 'export ' || u.name)
  -- Nobody has compared the list for Rust with another judge yet.
  WHERE u.file_path NOT GLOB '*.rs'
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
      WHEN unclear_reader = 'passed on' THEN 'passed_on'
      WHEN (same_names > 2 AND open_load IS NOT NULL OR asked_at IS NOT NULL) AND is_re_export = 0 AND is_type_only = 0
      THEN 'loaded_by_computed_name'
      WHEN own_use AND is_other_language AND is_in_all THEN 'only_in_all'
      WHEN own_use THEN 'only_in_own_file'
      ELSE 'no_use_found'
    END AS why
  FROM (
    SELECT marked.*,
      (
        SELECT MIN(a.place) FROM asked_for a
        WHERE a.name = marked.name AND substr(marked.file_path, 1, length(a.folder)) = a.folder
      ) AS asked_at,
      (
        SELECT MIN(l.place) FROM open_loads l
        WHERE substr(marked.file_path, 1, length(l.folder)) = l.folder
      ) AS open_load,
      -- `serve` in fifteen files `serve.ts` is there for something that knows the names.
      COUNT(*) OVER (
        PARTITION BY marked.name, replace(file_path, rtrim(file_path, replace(file_path, '/', '')), '')
      ) AS same_names
    FROM marked
  )
),
ranked AS MATERIALIZED (
  SELECT *,
    CASE
      WHEN why = 'no_use_found' THEN 0
      WHEN why = 'only_in_all' THEN 1
      -- Python has no word like `export` that could go.
      WHEN why = 'only_in_own_file' THEN iif(is_other_language, 4, 1)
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
  r.line_start,
  CASE r.rank WHEN 1 THEN 'in_own_file' WHEN 4 THEN 'in_own_file' WHEN 2 THEN 'possibly' WHEN 3 THEN 'unknown' ELSE 'no' END AS used,
  r.why,
  CASE
    WHEN r.why = r.uncertain_why THEN r.uncertain_at
    WHEN r.why IN ('only_in_own_file', 'only_in_all') THEN r.file_path || ':' || r.own_use
    WHEN r.why = 'loaded_by_computed_name' AND r.rank = 2 THEN ifnull(r.asked_at, r.open_load)
    WHEN r.why IN ('handed_on', 'loaded_by_computed_name', 'not_followed', 'passed_on') THEN r.unclear_place
  END AS seen_at,
  r.exported_by,
  r.is_default,
  r.re_export_source
FROM ranked r
CROSS JOIN params p
WHERE (p.include_uncertain = 1 OR r.rank < 2)
  AND (p.include_known_uses = 1 OR r.rank NOT IN (1, 4))
  AND NOT (r.kind = 'internal' AND r.rank = 4)
ORDER BY r.rank, r.file_path, r.name, r.re_export_source
LIMIT (SELECT row_limit FROM params)
