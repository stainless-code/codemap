-- Honors `// codemap-ignore-{next-line,file} exported-functions-without-callers` via the suppressions LEFT JOIN.
WITH params(path_prefix, row_limit, file_path, include_uncertain) AS (
  SELECT ?, ?, ?, ?
),
-- `import(`./pages/${name}.ts`)`
computed_paths AS MATERIALIZED (
  SELECT DISTINCT file_path || ':' || line_start AS place
  FROM dynamic_imports
  WHERE source_kind IN ('template', 'expression', 'pattern')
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
    AND f.language NOT IN ('python', 'go', 'rust')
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
-- What takes a function from its module without a call. Where nobody can tell
-- which one, `why` says so.
taken(module, name, why, place) AS MATERIALIZED (
  SELECT module, name, NULL, NULL FROM module_object_uses WHERE name != '*'
  UNION
  -- In Python, a function can have a definition for each `if` and `else`. All uses
  -- lead to one of them.
  SELECT s.file_path, s.name, NULL, NULL
  FROM files f
  CROSS JOIN symbols s ON s.file_path = f.path AND s.kind = 'function' AND s.scope_local_id = 0
  CROSS JOIN symbols t ON t.name = s.name AND t.kind = 'function' AND t.file_path = s.file_path
    AND t.scope_local_id = 0 AND t.id != s.id
  CROSS JOIN bindings b ON b.resolved_symbol_id = t.id
  WHERE f.language = 'python'
  UNION
  -- Another module can import any package of Go but these.
  SELECT f.path, '*', 'called_from_outside', NULL
  FROM files f CROSS JOIN scopes o ON o.file_path = f.path AND o.local_id = 0
  WHERE f.language = 'go' AND o.owner_symbol_name IS NOT 'main'
    AND '/' || f.path NOT GLOB '*/internal/*' AND f.path NOT GLOB '*_test.go'
  UNION
  -- An import with `# noqa` is there on purpose. And of `if windows: from .a import run`
  -- and `else: from .b import run`, the calls lead to one.
  SELECT i.resolved_path, p.imported_name, NULL, NULL
  FROM files f
  CROSS JOIN imports i ON i.file_path = f.path AND i.resolved_path IS NOT NULL
  CROSS JOIN import_specifiers p ON p.import_id = i.id AND p.kind = 'named'
  WHERE f.language = 'python'
    AND (
      EXISTS (
        SELECT 1 FROM runtime_markers m
        WHERE m.file_path = i.file_path AND m.kind = 'kept-import' AND m.line_start = i.line_number
      )
      OR EXISTS (
        SELECT 1 FROM import_specifiers o
        WHERE o.file_path = p.file_path AND o.local_name = p.local_name AND o.import_id <> p.import_id
      )
    )
  UNION
  SELECT module, '*',
    CASE
      WHEN file_path IN (SELECT path FROM import_only_files) THEN 'not_followed'
      WHEN file_path || ':' || line_start IN (SELECT place FROM computed_paths) THEN 'loaded_by_computed_name'
      ELSE 'handed_on'
    END,
    file_path || ':' || line_start
  FROM module_object_uses
  WHERE name = '*'
  UNION
  -- The calls in component files such as .vue aren't known, so an import counts.
  SELECT i.resolved_path, p.imported_name, NULL, NULL
  FROM import_only_files f
  CROSS JOIN imports i ON i.file_path = f.path AND i.resolved_path IS NOT NULL
  CROSS JOIN import_specifiers p ON p.import_id = i.id AND p.kind IN ('named', 'default')
  UNION
  SELECT f.path, p.imported_name, NULL, NULL
  FROM platform_files f
  CROSS JOIN imports i ON i.file_path = f.file_path
   AND substr(i.resolved_path, 1, length(f.stem) + 1) IN (f.stem || '.', f.stem || '/')
  CROSS JOIN import_specifiers p ON p.import_id = i.id AND p.kind IN ('named', 'default')
  UNION
  SELECT file_path, '*', 'called_from_outside', NULL
  FROM package_entries
  WHERE kind = 'export' AND is_private = 0 AND file_path IS NOT NULL
  UNION
  SELECT path, '*', 'called_from_outside', NULL
  FROM framework_entry_files
  -- In Python, whoever starts a file reads none of its names.
  WHERE path NOT IN (SELECT path FROM files WHERE language IN ('python', 'go', 'rust'))
  UNION
  SELECT e.file_path, '*', 'file_not_imported',
    e.file_path || ':' || MIN(iif(e.is_re_export = 1, e.line_start, NULL))
  FROM exports e
  WHERE e.file_path IN (SELECT path FROM unread_files)
  GROUP BY e.file_path
),
go_functions AS MATERIALIZED (
  SELECT s.id, s.file_path, s.name,
    rtrim(s.file_path, replace(s.file_path, '/', '')) AS folder
  FROM files f
  CROSS JOIN symbols s ON s.file_path = f.path AND s.kind = 'function' AND s.scope_local_id = 0
  WHERE f.language = 'go'
),
-- In Go, a package can have a function once for each system, in a file each. All uses
-- lead to one of them.
twins_in_use(file_path, name) AS MATERIALIZED (
  SELECT s.file_path, s.name
  FROM go_functions s
  JOIN go_functions t ON t.folder = s.folder AND t.name = s.name AND t.file_path != s.file_path
  CROSS JOIN bindings b ON b.resolved_symbol_id = t.id
),
-- `import * as x` and `export { x }`, or `export * as x from`
whole_modules(file_path, name, module) AS MATERIALIZED (
  SELECT e.file_path, e.name, i.resolved_path
  FROM import_specifiers s
  JOIN imports i ON i.id = s.import_id AND i.resolved_path IS NOT NULL
  JOIN exports e ON e.file_path = s.file_path
   AND COALESCE(e.re_export_imported_name, e.name) = s.local_name
  WHERE s.kind = 'namespace'
  UNION ALL
  SELECT file_path, name, re_export_resolved_path
  FROM exports
  WHERE is_re_export = 1 AND name != '*'
    AND re_export_imported_name IS NULL AND re_export_resolved_path IS NOT NULL
),
-- Behind `export * as x from "./helpers"`, `taken` knows what somebody takes from `x`.
-- If nobody can tell that, it can be all that is in there.
taken_whole(module, name, why, place) AS MATERIALIZED (
  SELECT DISTINCT ifnull(c.to_file, t.module), iif(c.to_file IS NULL, t.name, '*'),
    iif(c.to_file IS NOT NULL AND t.why = 'file_not_imported', 'passed_on', t.why), t.place
  FROM taken t
  CROSS JOIN (SELECT 0 AS behind UNION ALL SELECT 1) w
  LEFT JOIN re_export_chains c ON w.behind = 1 AND t.why IS NOT NULL AND c.to_name = '*'
    AND c.from_file = t.module AND t.name IN (c.from_name, '*')
  WHERE w.behind = 0 OR c.to_file IS NOT NULL
),
taken_from_module(file_path, name, why, place) AS MATERIALIZED (
  SELECT e.file_path, COALESCE(e.re_export_imported_name, e.name), t.why,
    iif(t.why = 'file_not_imported', NULL, t.place)
  FROM taken_whole t
  CROSS JOIN exports e ON e.file_path = t.module AND t.name IN (e.name, '*')
  UNION
  SELECT c.to_file, c.to_name, iif(t.why = 'file_not_imported', 'passed_on', t.why), t.place
  FROM taken_whole t
  CROSS JOIN re_export_chains c ON c.from_file = t.module AND t.name IN (c.from_name, '*')
  UNION
  SELECT o.file_path, o.name,
    iif(t.why = 'file_not_imported', 'passed_on', t.why), t.place
  FROM (
    SELECT module, name, why, place FROM taken_whole
    UNION
    SELECT c.to_file, c.to_name, t.why, t.place
    FROM taken_whole t
    CROSS JOIN re_export_chains c ON c.from_file = t.module AND t.name IN (c.from_name, '*')
  ) t
  CROSS JOIN whole_modules w ON w.file_path = t.module AND t.name IN (w.name, '*')
  -- What the module has, and what it passes on.
  CROSS JOIN (
    SELECT file_path AS module, file_path, COALESCE(re_export_imported_name, name) AS name
    FROM exports
    UNION ALL
    SELECT from_file, to_file, to_name FROM re_export_chains
  ) o ON o.module = w.module
  WHERE t.why IS NOT NULL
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
-- A call of a name that leads nowhere.
open_calls AS MATERIALIZED (
  SELECT callee_name AS name, file_path GLOB '*.go' AS is_go, MIN(file_path || ':' || line_start) AS place
  FROM calls
  WHERE callee_resolution_kind = 'unresolved' AND provenance IS NOT 'creates'
  GROUP BY callee_name, is_go
),
-- Files that name a function without a call: they import it, or pass it on.
named(module, name, place) AS MATERIALIZED (
  SELECT module, name, MIN(place)
  FROM (
    SELECT i.resolved_path AS module, p.imported_name AS name, p.file_path || ':' || p.line AS place
    FROM import_specifiers p CROSS JOIN imports i ON i.id = p.import_id AND i.resolved_path IS NOT NULL
    WHERE p.kind IN ('named', 'default')
    UNION ALL
    SELECT re_export_resolved_path, re_export_imported_name, file_path || ':' || line_start
    FROM exports
    WHERE is_re_export = 1 AND re_export_resolved_path IS NOT NULL
      AND re_export_imported_name IS NOT NULL AND kind <> 'internal'
  )
  GROUP BY module, name
),
-- The strongest reason has the lowest number. With 0 it's a use.
reasons(file_path, name, is_use, reason) AS MATERIALIZED (
  SELECT file_path, name, why IS NULL,
    CASE ifnull(why, '')
      WHEN '' THEN '0'
      WHEN 'called_from_outside' THEN '1'
      WHEN 'not_followed' THEN '2'
      WHEN 'loaded_by_computed_name' THEN '3'
      WHEN 'handed_on' THEN '4'
      WHEN 'file_not_imported' THEN '5'
      ELSE '6'
    END || ifnull(why, '') || ' ' || ifnull(place, '')
  FROM taken_from_module
),
uncalled AS MATERIALIZED (
  SELECT
    s.id, s.name, s.file_path, s.line_start, s.is_default_export,
    u.used AS uncertain,
    u.why AS uncertain_why,
    u.seen_at AS uncertain_at,
    c.coverage_pct,
    iif(s.parent_name IS NULL, (
      -- With `IN` for the two names, SQLite would read all of the file for each function.
      SELECT MIN(reason) FROM (
        SELECT t.reason FROM reasons t WHERE t.file_path = s.file_path AND t.name = s.name
        UNION ALL
        SELECT t.reason FROM reasons t
        WHERE t.file_path = s.file_path AND t.name = 'default' AND s.is_default_export = 1
      )
    ), (
      -- Whoever offers a namespace offers its functions. Whoever takes it may
      -- use others.
      SELECT MIN(t.reason) FROM reasons t
      WHERE t.file_path = s.file_path AND t.is_use = 0
        AND t.name IN (
          SELECT n.name FROM symbols n
          WHERE n.file_path = s.file_path AND n.parent_name IS NULL
            AND s.line_start BETWEEN n.line_start AND n.line_end
        )
    )) AS outside,
    iif(s.parent_name IS NULL, o.place, (
      -- `Shapes.draw()` for `namespace Shapes { export function draw() {} }`
      SELECT MIN(r.file_path || ':' || r.line_start) FROM "references" r
      WHERE r.name = s.name AND r.kind = 'member'
    )) AS open_call,
    (
      SELECT MIN(n.place) FROM named n
      WHERE n.module = s.file_path
        AND n.name IN (s.name, iif(s.is_default_export = 1, 'default', s.name))
    ) AS named_at
  FROM symbols s
  CROSS JOIN params p
  LEFT JOIN uncertain_uses u ON u.file_path = s.file_path AND u.name = s.name
  LEFT JOIN open_calls o ON o.name = s.name AND o.is_go = (s.file_path GLOB '*.go')
  LEFT JOIN coverage c
    ON  c.file_path  = s.file_path
    AND c.name       = s.name
    AND c.line_start = s.line_start
  LEFT JOIN suppressions sup
    ON  sup.file_path = s.file_path
    AND sup.recipe_id = 'exported-functions-without-callers'
    AND (sup.line_number = 0 OR sup.line_number = s.line_start)
  WHERE s.kind = 'function'
    AND s.body_line_count IS NOT NULL
    AND (
      s.is_exported = 1
      -- In Go, a package is one unit, and others see only a name with a capital.
      OR s.file_path GLOB '*.go' AND s.scope_local_id = 0 AND s.name NOT IN ('main', 'init', '_')
      -- `def _round()` in Python, which is only for its own file
      OR s.name GLOB '_[^_]*' AND s.scope_local_id = 0 AND s.file_path GLOB '*.py'
    )
    -- `go test` calls these.
    AND NOT (s.file_path GLOB '*_test.go'
      AND (s.name GLOB 'Test*' OR s.name GLOB 'Benchmark*' OR s.name GLOB 'Fuzz*' OR s.name GLOB 'Example*'))
    AND (s.file_path, s.name) NOT IN (SELECT file_path, name FROM twins_in_use)
    AND s.file_path NOT GLOB '*.pyi'
    -- Nobody has compared the list with another judge yet.
    AND s.file_path NOT GLOB '*.rs'
    AND s.file_path NOT IN (SELECT path FROM structure_only_files)
    AND substr(s.file_path, 1, length(p.path_prefix)) = p.path_prefix
    AND p.file_path IN ('', s.file_path)
    AND NOT EXISTS (
      SELECT 1 FROM calls
      WHERE provenance IS NOT 'creates'
        AND callee_symbol_id = s.id
    )
    AND NOT EXISTS (
      SELECT 1
      FROM bindings b
      JOIN "references" r ON r.id = b.reference_id
      WHERE b.resolved_symbol_id = s.id
        AND r.is_write = 0
        AND r.kind IN ('value', 'jsx')
        -- Import identifiers can also appear as value references.
        AND NOT EXISTS (
          SELECT 1 FROM import_specifiers i
          WHERE i.file_path = r.file_path
            AND (
              (i.local_name = r.name AND i.line = r.line_start
                AND i.column_start = r.column_start)
              OR (i.imported_name = r.name AND i.imported_line = r.line_start
                AND i.imported_column = r.column_start)
            )
        )
        -- Export identifiers remain references for navigation and rename.
        AND NOT EXISTS (
          SELECT 1 FROM exports e
          WHERE e.file_path = r.file_path
            AND e.file_path = s.file_path
            AND e.is_re_export = 0
            AND (
              (e.local_line = r.line_start
                AND e.local_column = r.column_start
                AND COALESCE(e.re_export_imported_name, e.name) = r.name)
              OR (e.is_default = 0 AND e.local_line IS NOT NULL
                AND e.line_start = r.line_start
                AND e.column_start = r.column_start
                AND e.name = r.name)
            )
        )
    )
    AND (c.coverage_pct IS NULL OR c.coverage_pct = 0)
    AND sup.id IS NULL
),
judged AS MATERIALIZED (
  SELECT *,
    CASE
      WHEN uncertain = 'unknown' THEN uncertain_why
      WHEN outside < '5' THEN substr(outside, 2, instr(outside, ' ') - 2)
      WHEN uncertain IS NOT NULL THEN uncertain_why
      WHEN open_call IS NOT NULL THEN 'called_on_unknown_object'
      WHEN outside IS NOT NULL THEN substr(outside, 2, instr(outside, ' ') - 2)
      WHEN same_names > 2 AND open_load IS NOT NULL OR asked_at IS NOT NULL THEN 'loaded_by_computed_name'
      WHEN named_at IS NOT NULL THEN 'imported_not_called'
      ELSE 'no_use_found'
    END AS why
  FROM (
    SELECT uncalled.*,
      (
        SELECT MIN(a.place) FROM asked_for a
        WHERE a.name = uncalled.name AND substr(uncalled.file_path, 1, length(a.folder)) = a.folder
      ) AS asked_at,
      (
        SELECT MIN(l.place) FROM open_loads l
        WHERE substr(uncalled.file_path, 1, length(l.folder)) = l.folder
      ) AS open_load,
      -- `serve` in fifteen files `serve.ts` is there for something that knows the names.
      COUNT(*) OVER (
        PARTITION BY uncalled.name, replace(file_path, rtrim(file_path, replace(file_path, '/', '')), '')
      ) AS same_names
    FROM uncalled
    WHERE outside IS NULL OR outside > '1' OR file_path GLOB '*.go'
  )
),
ranked AS MATERIALIZED (
  SELECT *,
    CASE
      WHEN why IN ('no_use_found', 'imported_not_called') THEN 0
      WHEN why = uncertain_why THEN iif(uncertain = 'possibly', 1, 2)
      WHEN why IN ('called_on_unknown_object', 'file_not_imported', 'passed_on') THEN 1
      WHEN why = 'loaded_by_computed_name' AND outside IS NULL THEN 1
      ELSE 2
    END AS rank
  FROM judged
)
SELECT
  r.name,
  r.file_path,
  r.line_start,
  CASE r.rank WHEN 0 THEN 'no' WHEN 1 THEN 'possibly' ELSE 'unknown' END AS used,
  r.why,
  CASE
    WHEN r.why = r.uncertain_why THEN r.uncertain_at
    WHEN r.why = 'called_on_unknown_object' THEN r.open_call
    WHEN r.why = 'imported_not_called' THEN r.named_at
    WHEN r.why = 'loaded_by_computed_name' AND r.rank = 1 THEN ifnull(r.asked_at, r.open_load)
    WHEN r.outside IS NOT NULL THEN nullif(substr(r.outside, instr(r.outside, ' ') + 1), '')
  END AS seen_at,
  r.coverage_pct
FROM ranked r
CROSS JOIN params p
WHERE p.include_uncertain = 1 OR r.rank = 0
ORDER BY r.rank, r.coverage_pct ASC NULLS LAST, r.file_path, r.line_start, r.name
LIMIT (SELECT row_limit FROM params)
