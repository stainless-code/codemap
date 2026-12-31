-- Own exports, as places for an edit. `codemap_edits` asks `unimported-exports`
-- which of them nobody imports, and adds what has to be written.
WITH params(in_file, include_test_only) AS (
  SELECT ?, ?
)
SELECT
  e.file_path,
  COALESCE(e.statement_line_start, e.line_start) AS line_start,
  e.name,
  e.kind,
  p.include_test_only AS edit_include_test_only
FROM params p
CROSS JOIN exports e
WHERE e.is_default = 0
  AND e.is_re_export = 0
  -- Only TypeScript and JavaScript have the word.
  AND e.file_path NOT IN (SELECT path FROM other_language_files)
  AND (
    p.in_file IS NULL
    OR e.file_path = rtrim(p.in_file, '/')
    OR substr(e.file_path, 1, length(rtrim(p.in_file, '/')) + 1) = rtrim(p.in_file, '/') || '/'
  )
ORDER BY e.file_path, line_start, e.name
