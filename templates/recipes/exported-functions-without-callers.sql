-- Honors `// codemap-ignore-{next-line,file} exported-functions-without-callers` via the suppressions LEFT JOIN.
WITH params(path_prefix, row_limit, file_path, include_uncertain) AS (
  SELECT ?, ?, ?, ?
),
taken(module, name) AS MATERIALIZED (
  SELECT module, name FROM module_object_uses
  UNION
  -- The calls in component files such as .vue aren't known, so an import counts.
  SELECT i.resolved_path, p.imported_name
  FROM import_only_files f
  CROSS JOIN imports i ON i.file_path = f.path AND i.resolved_path IS NOT NULL
  CROSS JOIN import_specifiers p ON p.import_id = i.id AND p.kind IN ('named', 'default')
),
taken_from_module(file_path, name) AS MATERIALIZED (
  SELECT e.file_path, COALESCE(e.re_export_imported_name, e.name)
  FROM taken t
  CROSS JOIN exports e ON e.file_path = t.module AND t.name IN (e.name, '*')
  UNION
  SELECT r.to_file, r.to_name
  FROM taken t
  CROSS JOIN re_export_chains r ON r.from_file = t.module AND t.name IN (r.from_name, '*')
),
entry_files AS MATERIALIZED (
  -- In Python, whoever starts a file reads none of its names.
  SELECT path, rule FROM framework_entry_files
  WHERE path NOT IN (SELECT path FROM other_language_files)
)
SELECT
  s.name,
  s.file_path,
  s.line_start,
  CASE WHEN u.used IS NOT NULL THEN u.used WHEN ef.path IS NOT NULL THEN 'unknown' ELSE 'no' END AS used,
  CASE
    WHEN u.why IS NOT NULL THEN u.why
    WHEN ef.path IS NOT NULL THEN 'called_from_outside'
    ELSE 'no_use_found'
  END AS why,
  u.seen_at,
  c.coverage_pct,
  ef.path IS NOT NULL AS is_entry_file,
  ef.rule AS entry_rule
FROM symbols s
CROSS JOIN params p
LEFT JOIN entry_files ef ON ef.path = s.file_path
LEFT JOIN uncertain_uses u ON u.file_path = s.file_path AND u.name = s.name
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
  AND s.is_exported = 1
  AND s.file_path NOT GLOB '*.pyi'
  AND substr(s.file_path, 1, length(p.path_prefix)) = p.path_prefix
  AND p.file_path IN ('', s.file_path)
  AND NOT EXISTS (
    SELECT 1 FROM calls
    WHERE provenance IS NOT 'creates'
      AND callee_symbol_id = s.id
  )
  AND NOT EXISTS (
    SELECT 1 FROM calls
    WHERE callee_name = s.name
      AND provenance IS NOT 'creates'
      AND callee_resolution_kind IS NOT 'library'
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
  AND (c.coverage_pct IS NULL OR c.coverage_pct = 0)
  AND sup.id IS NULL
  AND (p.include_uncertain = 1 OR u.used IS NULL)
  AND NOT EXISTS (
    SELECT 1 FROM taken_from_module t
    WHERE t.file_path = s.file_path
      AND (t.name = s.name OR (s.is_default_export = 1 AND t.name = 'default'))
  )
ORDER BY
  is_entry_file ASC,
  c.coverage_pct ASC NULLS LAST,
  s.file_path ASC,
  s.line_start ASC,
  s.name ASC
LIMIT (SELECT row_limit FROM params)
