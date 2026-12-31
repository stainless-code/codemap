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
-- What takes a function from its module without a call. Where nobody can tell
-- which one, `why` says so.
taken(module, name, why, place) AS MATERIALIZED (
  SELECT module, name, NULL, NULL FROM module_object_uses WHERE name != '*'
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
  SELECT file_path, '*', 'called_from_outside', NULL
  FROM package_entries
  WHERE kind = 'export' AND is_private = 0 AND file_path IS NOT NULL
  UNION
  SELECT path, '*', 'called_from_outside', NULL
  FROM framework_entry_files
  -- In Python, whoever starts a file reads none of its names.
  WHERE path NOT IN (SELECT path FROM files WHERE language IN ('python', 'go', 'rust'))
),
taken_from_module(file_path, name, why, place) AS MATERIALIZED (
  SELECT e.file_path, COALESCE(e.re_export_imported_name, e.name), t.why, t.place
  FROM taken t
  CROSS JOIN exports e ON e.file_path = t.module AND t.name IN (e.name, '*')
  UNION
  SELECT c.to_file, c.to_name, t.why, t.place
  FROM taken t
  CROSS JOIN re_export_chains c ON c.from_file = t.module AND t.name IN (c.from_name, '*')
),
-- A call of a name that leads nowhere.
open_calls AS MATERIALIZED (
  SELECT callee_name AS name, MIN(file_path || ':' || line_start) AS place
  FROM calls
  WHERE callee_resolution_kind = 'unresolved' AND provenance IS NOT 'creates'
  GROUP BY callee_name
),
uncalled AS (
  SELECT
    s.id, s.name, s.file_path, s.line_start, s.is_default_export,
    u.used AS uncertain,
    u.why AS uncertain_why,
    u.seen_at AS uncertain_at,
    c.coverage_pct,
    (
      -- The strongest reason has the first letter.
      SELECT MIN(
        CASE t.why
          WHEN 'called_from_outside' THEN '1'
          WHEN 'not_followed' THEN '2'
          WHEN 'loaded_by_computed_name' THEN '3'
          ELSE '4'
        END || t.why || ' ' || ifnull(t.place, '')
      )
      FROM taken_from_module t
      WHERE t.file_path = s.file_path
        AND t.name IN (s.name, iif(s.is_default_export = 1, 'default', s.name))
    ) AS outside,
    o.place AS open_call
  FROM symbols s
  CROSS JOIN params p
  LEFT JOIN uncertain_uses u ON u.file_path = s.file_path AND u.name = s.name
  LEFT JOIN open_calls o ON o.name = s.name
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
    AND NOT EXISTS (
      SELECT 1 FROM taken_from_module t
      WHERE t.file_path = s.file_path
        AND t.why IS NULL
        AND t.name IN (s.name, iif(s.is_default_export = 1, 'default', s.name))
    )
),
judged AS (
  SELECT *,
    CASE
      WHEN uncertain = 'unknown' THEN uncertain_why
      WHEN outside IS NOT NULL THEN substr(outside, 2, instr(outside, ' ') - 2)
      WHEN uncertain IS NOT NULL THEN uncertain_why
      WHEN open_call IS NOT NULL THEN 'called_on_unknown_object'
      WHEN is_default_export AND NOT EXISTS (SELECT 1 FROM dependencies d WHERE d.to_path = file_path)
      THEN 'default_export'
      ELSE 'no_use_found'
    END AS why
  FROM uncalled
),
ranked AS (
  SELECT *,
    CASE
      WHEN why = 'no_use_found' THEN 0
      WHEN why IN ('called_on_unknown_object', 'default_export') THEN 1
      WHEN uncertain_why = why AND uncertain = 'possibly' THEN 1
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
    WHEN r.outside IS NOT NULL THEN nullif(substr(r.outside, instr(r.outside, ' ') + 1), '')
  END AS seen_at,
  r.coverage_pct
FROM ranked r
CROSS JOIN params p
WHERE p.include_uncertain = 1 OR r.rank = 0
ORDER BY r.rank, r.coverage_pct ASC NULLS LAST, r.file_path, r.line_start, r.name
LIMIT (SELECT row_limit FROM params)
