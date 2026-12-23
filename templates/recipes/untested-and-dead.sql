-- Honors `// codemap-ignore-{next-line,file} untested-and-dead` via the suppressions LEFT JOIN.
WITH params(path_prefix, row_limit) AS (
  SELECT ?, ?
),
lazily_loaded AS (
  SELECT s.id
  FROM dynamic_imports d
  JOIN symbols s ON s.file_path = d.resolved_path
  UNION
  SELECT s.id
  FROM dynamic_imports d
  JOIN re_export_chains r ON r.from_file = d.resolved_path
  JOIN symbols s ON s.file_path = r.to_file
   AND (s.name = r.to_name OR (s.is_default_export = 1 AND r.to_name = 'default'))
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
)
SELECT
  s.name,
  s.file_path,
  s.line_start,
  COALESCE(c.coverage_pct, 0) AS coverage_pct,
  CASE
    WHEN s.file_path IN (SELECT path FROM entry_files) THEN 'low'
    WHEN c.coverage_pct = 0 THEN 'high'
    ELSE 'medium'
  END AS confidence,
  s.file_path IN (SELECT path FROM entry_files) AS is_entry_file
FROM symbols s
CROSS JOIN params p
LEFT JOIN coverage c
  ON  c.file_path  = s.file_path
  AND c.name       = s.name
  AND c.line_start = s.line_start
LEFT JOIN suppressions sup
  ON  sup.file_path = s.file_path
  AND sup.recipe_id = 'untested-and-dead'
  AND (sup.line_number = 0 OR sup.line_number = s.line_start)
WHERE s.kind = 'function'
  AND s.body_line_count IS NOT NULL
  AND s.is_exported = 1
  AND substr(s.file_path, 1, length(p.path_prefix)) = p.path_prefix
  AND s.id NOT IN (SELECT id FROM lazily_loaded)
  AND NOT EXISTS (
    SELECT 1 FROM calls
    WHERE (provenance IS NULL OR provenance = 'ast')
      AND callee_symbol_id = s.id
  )
  AND NOT EXISTS (
    SELECT 1 FROM calls
    WHERE callee_name = s.name
      AND (provenance IS NULL OR provenance = 'ast')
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
  AND COALESCE(c.coverage_pct, 0) = 0
  AND sup.id IS NULL
ORDER BY
  CASE confidence WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END,
  s.file_path ASC,
  s.line_start ASC
LIMIT (SELECT row_limit FROM params)
