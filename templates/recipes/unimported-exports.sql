-- Exports with no resolved importer, including consumers through barrels.
-- Incomplete or unconsumed barrel paths and unresolved named imports are
-- evidence for review. Default exports are skipped as possible entry points.
WITH RECURSIVE params(path_prefix, row_limit, include_known_uses, count_test_imports, file_path, include_uncertain) AS (
  SELECT ?, ?, ?, ?, ?, ?
),
ignored_files AS MATERIALIZED (
  SELECT t.path FROM params p CROSS JOIN test_files t WHERE p.count_test_imports = 0
),
entry_files AS MATERIALIZED (
  SELECT path, rule FROM framework_entry_files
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
-- Who reads a name of a file, also through barrels. The name '*' is all of them.
reads(path, name, reader) AS (
  SELECT i.resolved_path, s.imported_name, 'import'
  FROM imports i
  CROSS JOIN import_specifiers s ON s.import_id = i.id
  WHERE i.resolved_path IS NOT NULL
    AND s.kind IN ('named', 'default')
    AND s.id NOT IN (SELECT id FROM passed_on)
    AND i.file_path NOT IN (SELECT path FROM ignored_files)
  UNION
  -- `from tools import *` in Python: the names that the file then uses.
  SELECT s.file_path, s.name, 'import'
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
  SELECT f.path, '*', 'whole object'
  FROM other_language_files p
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
  SELECT s.file_path, s.name, 'import'
  FROM other_language_files f
  CROSS JOIN calls c ON c.file_path = f.path AND c.provenance = 'fixture'
  CROSS JOIN symbols s ON s.id = c.callee_symbol_id
  WHERE f.path NOT IN (SELECT path FROM ignored_files)
  UNION
  -- An object that is handed on whole holds the values, not the types.
  SELECT module, name,
    iif(name = '*' AND file_path NOT IN (SELECT path FROM import_only_files), 'whole object', 'import')
  FROM module_object_uses
  WHERE file_path NOT IN (SELECT path FROM ignored_files)
  UNION
  SELECT p.path, s.imported_name, 'import'
  FROM platform_files p
  CROSS JOIN imports i ON i.file_path = p.file_path
   AND substr(i.resolved_path, 1, length(p.stem) + 1) IN (p.stem || '.', p.stem || '/')
  CROSS JOIN import_specifiers s ON s.import_id = i.id
  WHERE s.kind IN ('named', 'default')
    AND s.id NOT IN (SELECT id FROM passed_on)
    AND p.file_path NOT IN (SELECT path FROM ignored_files)
  UNION
  SELECT p.path, m.name,
    iif(m.name = '*' AND m.file_path NOT IN (SELECT path FROM import_only_files), 'whole object', 'import')
  FROM platform_files p
  CROSS JOIN module_object_uses m ON m.file_path = p.file_path
   AND substr(m.module, 1, length(p.stem) + 1) IN (p.stem || '.', p.stem || '/')
  WHERE m.file_path NOT IN (SELECT path FROM ignored_files)
  UNION
  SELECT file_path, '*', iif(is_private, 'private package', 'public package')
  FROM package_entries
  WHERE kind = 'export' AND file_path IS NOT NULL
  UNION
  -- In Python, whoever starts a file reads none of its names.
  SELECT path, '*', 'entry file' FROM entry_files
  WHERE path NOT IN (SELECT path FROM other_language_files)
  UNION
  SELECT x.source_path, x.source_name, r.reader
  FROM reads r
  CROSS JOIN re_exports x ON x.file_path = r.path AND x.name = r.name
   -- module_object_uses says what an import takes from `export * as x`.
   AND (r.reader != 'import' OR r.name = '*' OR x.source_name != '*')
  UNION
  SELECT x.source_path, x.source_name, r.reader
  FROM reads r
  CROSS JOIN re_exports x ON x.file_path = r.path AND x.name != '*'
  WHERE r.name = '*'
  UNION
  SELECT x.source_path, r.name, r.reader
  FROM reads r
  CROSS JOIN re_exports x ON x.file_path = r.path AND x.name = '*'
  WHERE r.name != '*' AND EXISTS (
    SELECT 1 FROM exports o
    WHERE o.name IN (r.name, '*') AND o.file_path = x.source_path
  )
),
read_exports(id, reader) AS MATERIALIZED (
  SELECT id, reader
  FROM (
    SELECT e.id, e.is_type_only, r.reader
    FROM reads r
    CROSS JOIN exports e ON e.file_path = r.path AND e.name = r.name
    UNION ALL
    SELECT e.id, e.is_type_only, r.reader
    FROM reads r
    CROSS JOIN exports e ON e.file_path = r.path
    WHERE r.name = '*'
    UNION ALL
    SELECT e.id, e.is_type_only, r.reader
    FROM reads r
    CROSS JOIN exports e ON e.file_path = r.path AND e.name = '*'
    WHERE NOT EXISTS (SELECT 1 FROM exports o WHERE o.file_path = r.path AND o.name = r.name)
  )
  WHERE reader != 'whole object' OR is_type_only = 0
),
unresolved_specifiers AS MATERIALIZED (
  SELECT i.file_path, i.source, s.imported_name
  FROM imports i
  JOIN import_specifiers s ON s.import_id = i.id
  WHERE i.resolved_path IS NULL
    AND s.kind = 'named'
    AND i.file_path NOT IN (SELECT path FROM other_language_files)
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
  WHERE e.id NOT IN (SELECT id FROM read_exports WHERE reader IN ('import', 'whole object'))
    AND e.is_default = 0
    AND e.kind <> 'internal'
    AND NOT (e.name = '*' AND e.file_path IN (SELECT path FROM other_language_files))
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
marked AS (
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
    ef.path IS NOT NULL AS is_entry_file,
    ef.rule AS entry_rule,
    u.file_path IN (SELECT path FROM other_language_files) AS is_other_language,
    c.used AS uncertain,
    c.why AS uncertain_why,
    c.seen_at AS uncertain_at
  FROM unimported u
  LEFT JOIN outside_readers o ON o.id = u.id
  LEFT JOIN entry_files ef ON ef.path = u.file_path
  LEFT JOIN uncertain_uses c ON c.file_path = u.file_path AND c.name = u.name
),
ranked AS (
  SELECT *,
    own_use IS NOT NULL AS used_in_file,
    CASE
      WHEN is_other_language THEN iif(uncertain IS NOT NULL, 2, own_use IS NOT NULL)
      WHEN is_entry_file THEN 3
      WHEN exported_by IN ('public package', 'entry file') THEN 2
      ELSE own_use IS NOT NULL
    END AS known_use
  FROM marked
),
-- Cut the list before the costly evidence of each row.
listed AS MATERIALIZED (
  SELECT r.*
  FROM ranked r
  CROSS JOIN params p
  WHERE (p.include_known_uses = 1 OR r.known_use = 0)
    AND (p.include_uncertain = 1 OR r.uncertain IS NULL)
  ORDER BY r.known_use, r.file_path, r.name, r.re_export_source
  LIMIT (SELECT row_limit FROM params)
),
judged AS (
  SELECT *,
    CASE
      WHEN uncertain IS NOT NULL THEN uncertain
      WHEN is_other_language THEN 'no'
      WHEN known_use > 1 THEN 'unknown'
      WHEN used_in_file THEN 'no'
      WHEN is_passed_on OR is_asked_for THEN 'possibly'
      ELSE 'no'
    END AS used,
    CASE
      WHEN uncertain IS NOT NULL THEN uncertain_why
      WHEN NOT is_other_language AND known_use > 1 THEN 'called_from_outside'
      WHEN used_in_file THEN 'only_in_own_file'
      WHEN is_other_language THEN 'no_use_found'
      WHEN is_passed_on THEN 'passed_on'
      WHEN is_asked_for THEN 'import_leads_nowhere'
      ELSE 'no_use_found'
    END AS why,
    COALESCE(uncertain_at, iif(used_in_file AND known_use = 1, file_path || ':' || own_use, NULL)) AS seen_at
  FROM (
    SELECT u.*,
      EXISTS (
        SELECT 1 FROM re_export_chains r WHERE r.to_file = u.file_path AND r.to_name = u.name
      ) AS is_passed_on,
      NOT u.is_other_language
        AND u.name IN (SELECT imported_name FROM unresolved_specifiers) AS is_asked_for
    FROM listed u
  ) u
)
SELECT
  u.name,
  u.kind,
  u.file_path,
  u.used,
  u.why,
  u.seen_at,
  u.is_default,
  u.re_export_source,
  u.used_in_file,
  u.exported_by,
  u.is_entry_file,
  u.entry_rule,
  CASE
    WHEN u.is_passed_on
    THEN 'reexport_chain_possible'
    WHEN u.is_asked_for
    THEN 'unresolved_import_blind_spot'
    ELSE 'no_direct_import'
  END AS reason,
  CASE
    WHEN u.is_passed_on
    THEN COALESCE(
      (
        SELECT
          CASE
            WHEN chain_total > 3
            THEN json_insert(chain_hops, '$[#]', json_object('truncated', json('true')))
            ELSE chain_hops
          END
        FROM (
          SELECT
            (
              SELECT COUNT(*)
              FROM re_export_chains r
              WHERE r.to_file = u.file_path
                AND r.to_name = u.name
            ) AS chain_total,
            COALESCE(
              (
                SELECT json_group_array(
                  json_object(
                    'kind',
                    'reexport',
                    'from_file',
                    from_file,
                    'to_file',
                    to_file,
                    'hops',
                    hops,
                    'truncated',
                    truncated
                  )
                )
                FROM (
                  SELECT r.from_file, r.to_file, r.hops, r.truncated
                  FROM re_export_chains r
                  WHERE r.to_file = u.file_path
                    AND r.to_name = u.name
                  ORDER BY r.from_file, r.hops
                  LIMIT 3
                )
              ),
              '[]'
            ) AS chain_hops
        )
      ),
      '[]'
    )
    WHEN u.is_asked_for
    THEN COALESCE(
      (
        SELECT
          CASE
            WHEN hop_total > 3
            THEN json_insert(unresolved_hops, '$[#]', json_object('truncated', json('true')))
            ELSE unresolved_hops
          END
        FROM (
          SELECT
            (
              SELECT COUNT(*)
              FROM unresolved_specifiers
              WHERE imported_name = u.name
            ) AS hop_total,
            COALESCE(
              (
                SELECT json_group_array(
                  json_object(
                    'kind',
                    'unresolved_import',
                    'file_path',
                    file_path,
                    'source',
                    source,
                    'specifier',
                    specifier
                  )
                )
                FROM (
                  SELECT file_path, source, imported_name AS specifier
                  FROM unresolved_specifiers
                  WHERE imported_name = u.name
                  ORDER BY file_path, source, specifier
                  LIMIT 3
                )
              ),
              '[]'
            ) AS unresolved_hops
        )
      ),
      '[]'
    )
    ELSE '[]'
  END AS evidence_json
FROM judged u
ORDER BY u.known_use, u.file_path, u.name, u.re_export_source
