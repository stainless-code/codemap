-- Static dead exports with zero (or unmeasured) coverage — adds `confidence` over `untested-and-dead`.
-- Honors `// codemap-ignore-{next-line,file}` for `untested-and-dead` or `coverage-confirmed-dead`.
SELECT
  s.name,
  s.kind,
  s.file_path,
  s.line_start,
  COALESCE(c.coverage_pct, 0) AS coverage_pct,
  (
    SELECT COUNT(*)
    FROM calls
    WHERE (callee_symbol_id = s.id OR callee_name = s.name)
      AND (provenance IS NULL OR provenance = 'ast')
  ) AS caller_count,
  CASE
    WHEN c.coverage_pct IS NOT NULL AND c.coverage_pct = 0 THEN 'high'
    ELSE 'medium'
  END AS confidence,
  CASE
    WHEN c.coverage_pct IS NOT NULL AND c.coverage_pct = 0
    THEN 'no_callers_and_zero_coverage'
    ELSE 'no_callers_and_coverage_unmeasured'
  END AS reason
FROM symbols s
LEFT JOIN coverage c
  ON c.file_path = s.file_path
  AND c.name = s.name
  AND c.line_start = s.line_start
LEFT JOIN suppressions sup
  ON sup.file_path = s.file_path
  AND sup.recipe_id IN ('untested-and-dead', 'coverage-confirmed-dead')
  AND (sup.line_number = 0 OR sup.line_number = s.line_start)
WHERE s.kind = 'function'
  AND s.body_line_count IS NOT NULL
  AND s.is_exported = 1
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
ORDER BY confidence DESC, s.file_path ASC, s.line_start ASC
LIMIT 100
