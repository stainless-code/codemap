-- Exports with no resolved importer, including consumers through barrels.
-- Incomplete or unconsumed barrel paths and unresolved named imports are
-- evidence for review. Default exports are skipped as possible entry points.
WITH params(path_prefix, row_limit) AS (
  SELECT ?, ?
),
resolved_specifiers AS (
  SELECT i.resolved_path, s.imported_name, s.kind
  FROM imports i
  JOIN import_specifiers s ON s.import_id = i.id
  WHERE i.resolved_path IS NOT NULL
    AND s.kind != 'side-effect'
  UNION
  SELECT resolved_path, '*', 'lazy'
  FROM dynamic_imports
  WHERE resolved_path IS NOT NULL
),
used_exports AS (
  SELECT e.id
  FROM resolved_specifiers s
  JOIN exports e ON e.file_path = s.resolved_path
   AND (
     s.kind = 'namespace'
     OR (s.kind = 'lazy' AND e.kind != 'type')
     OR e.name = s.imported_name
   )
  UNION
  SELECT e.id
  FROM resolved_specifiers s
  JOIN re_export_chains r ON r.from_file = s.resolved_path
   AND (s.kind IN ('namespace', 'lazy') OR r.from_name = s.imported_name)
   AND r.truncated = 0
  JOIN exports e ON e.file_path = r.to_file
   AND COALESCE(e.re_export_imported_name, e.name) = r.to_name
   AND e.is_re_export = 0
   AND (s.kind != 'lazy' OR e.kind != 'type')
),
unresolved_specifiers AS MATERIALIZED (
  SELECT i.file_path, i.source, s.imported_name
  FROM imports i
  JOIN import_specifiers s ON s.import_id = i.id
  WHERE i.resolved_path IS NULL
    AND s.kind = 'named'
),
-- A page that Next.js or another framework finds by its place needs no import.
framework_folders(config, folder, stems) AS (
  VALUES
    ('next.config.*', 'pages/', NULL),
    ('next.config.*', 'src/pages/', NULL),
    ('next.config.*', 'app/', ' template default loading error global-error not-found forbidden unauthorized sitemap robots manifest icon apple-icon opengraph-image twitter-image '),
    ('next.config.*', 'src/app/', ' template default loading error global-error not-found forbidden unauthorized sitemap robots manifest icon apple-icon opengraph-image twitter-image '),
    ('astro.config.*', 'src/pages/', NULL),
    ('nuxt.config.*', 'server/api/', NULL),
    ('nuxt.config.*', 'server/routes/', NULL),
    ('react-router.config.*', 'app/routes/', NULL),
    ('remix.config.*', 'app/routes/', NULL)
),
code_files AS MATERIALIZED (
  SELECT
    path,
    dir,
    substr(path, length(dir) + 1) AS name
  FROM (
    SELECT path, rtrim(path, replace(path, '/', '')) AS dir
    FROM files
    WHERE language IN ('ts', 'tsx', 'js', 'jsx', 'mts', 'cts', 'mjs', 'cjs')
  )
),
-- An app without a config file: the package of a file that imports Next.js.
next_apps AS MATERIALIZED (
  SELECT DISTINCT COALESCE(
    (
      SELECT substr(m.path, 1, length(m.path) - length('package.json'))
      FROM files m
      WHERE (m.path = 'package.json' OR m.path GLOB '*/package.json')
        AND substr(i.file_path, 1, length(m.path) - length('package.json'))
          = substr(m.path, 1, length(m.path) - length('package.json'))
      ORDER BY length(m.path) DESC
      LIMIT 1
    ),
    ''
  ) AS dir
  FROM (
    SELECT file_path FROM imports WHERE source = 'next'
    UNION
    SELECT file_path FROM imports WHERE source GLOB 'next/*'
  ) i
),
framework_roots AS MATERIALIZED (
  SELECT c.dir || ff.folder AS folder, ff.stems
  FROM code_files c
  JOIN framework_folders ff ON c.name GLOB ff.config
  UNION
  SELECT a.dir || ff.folder, ff.stems
  FROM next_apps a
  JOIN framework_folders ff ON ff.config = 'next.config.*'
),
entry_files AS MATERIALIZED (
  SELECT path
  FROM code_files
  WHERE name IN (
      '+page.ts', '+page.js', '+page.server.ts', '+page.server.js',
      '+layout.ts', '+layout.js', '+layout.server.ts', '+layout.server.js',
      '+server.ts', '+server.js', '+error.ts', '+error.js'
    )
    OR (
      (dir GLOB 'app/*' OR dir GLOB '*/app/*')
      AND name IN (
        'page.tsx', 'page.ts', 'page.jsx', 'page.js',
        'layout.tsx', 'layout.ts', 'layout.jsx', 'layout.js',
        'route.ts', 'route.js'
      )
    )
  UNION
  SELECT f.path
  FROM framework_roots fr
  JOIN code_files f ON substr(f.path, 1, length(fr.folder)) = fr.folder
  WHERE fr.stems IS NULL
    OR instr(fr.stems, ' ' || substr(f.name, 1, instr(f.name, '.') - 1) || ' ') > 0
),
unimported AS (
  -- File-scope suppressions only — `exports` has no line_number column.
  SELECT
    e.name,
    e.kind,
    e.file_path,
    e.is_default,
    e.re_export_source,
    COALESCE(e.re_export_imported_name, e.name) AS local_name
  FROM exports e
  CROSS JOIN params p
  LEFT JOIN suppressions s
    ON s.file_path = e.file_path
   AND s.recipe_id = 'unimported-exports'
   AND s.line_number = 0
  WHERE e.id NOT IN (SELECT id FROM used_exports)
    AND e.is_default = 0
    AND e.kind != 're-export'
    AND s.id IS NULL
    AND substr(e.file_path, 1, length(p.path_prefix)) = p.path_prefix
),
-- Cut the list before the costly evidence of each row.
listed AS MATERIALIZED (
  SELECT
    u.*,
    EXISTS (
      SELECT 1
      FROM symbols s
      JOIN bindings b ON b.resolved_symbol_id = s.id
      JOIN "references" r ON r.id = b.reference_id
      WHERE s.file_path = u.file_path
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
    ) AS used_in_file,
    u.file_path IN (SELECT path FROM entry_files) AS is_entry_file
  FROM unimported u
  ORDER BY is_entry_file, used_in_file, u.file_path, u.name
  LIMIT (SELECT row_limit FROM params)
)
SELECT
  u.name,
  u.kind,
  u.file_path,
  u.is_default,
  u.re_export_source,
  u.used_in_file,
  u.is_entry_file,
  CASE
    WHEN EXISTS (
      SELECT 1
      FROM re_export_chains r
      WHERE r.to_file = u.file_path
        AND r.to_name = u.name
    )
    THEN 'reexport_chain_possible'
    WHEN EXISTS (
      SELECT 1
      FROM unresolved_specifiers
      WHERE imported_name = u.name
    )
    THEN 'unresolved_import_blind_spot'
    ELSE 'no_direct_import'
  END AS reason,
  CASE
    WHEN EXISTS (
      SELECT 1
      FROM re_export_chains r
      WHERE r.to_file = u.file_path
        AND r.to_name = u.name
    )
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
    WHEN EXISTS (
      SELECT 1
      FROM unresolved_specifiers
      WHERE imported_name = u.name
    )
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
FROM listed u
ORDER BY u.is_entry_file, u.used_in_file, u.file_path, u.name
