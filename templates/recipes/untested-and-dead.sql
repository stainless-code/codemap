-- Honors `// codemap-ignore-{next-line,file} untested-and-dead` via the suppressions LEFT JOIN.
SELECT
  s.name,
  s.file_path,
  s.line_start,
  COALESCE(c.coverage_pct, 0) AS coverage_pct
FROM symbols s
LEFT JOIN coverage c
  ON  c.file_path  = s.file_path
  AND c.name       = s.name
  AND c.line_start = s.line_start
LEFT JOIN suppressions sup
  ON  sup.file_path = s.file_path
  AND sup.recipe_id = 'untested-and-dead'
  AND (sup.line_number = 0 OR sup.line_number = s.line_start)
WHERE s.kind = 'function'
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
          AND i.line = r.line_start
          AND (
            (i.local_name = r.name AND i.column_start = r.column_start)
            OR (i.imported_name = r.name AND i.local_name != r.name
                AND r.column_start < i.column_start)
          )
      )
  )
  AND COALESCE(c.coverage_pct, 0) = 0
  AND sup.id IS NULL
ORDER BY s.file_path ASC, s.line_start ASC
LIMIT 100
