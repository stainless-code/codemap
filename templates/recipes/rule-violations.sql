-- Honors `// codemap-ignore-{next-line,file} rule-violations` via the
-- suppressions LEFT JOIN on each branch.
SELECT
  i.file_path AS file_path,
  i.line_number AS line,
  i.line_number AS line_start,
  r.name AS rule_name,
  'banned-import' AS kind,
  CASE
    WHEN i.source GLOB r.source_glob THEN i.source
    ELSE i.resolved_path
  END AS matched_value,
  r.message AS message,
  'banned_import_match' AS reason,
  json_array(
    json_object(
      'rule_name', r.name,
      'kind', 'banned-import',
      'source_glob', r.source_glob,
      'matched_value', CASE
        WHEN i.source GLOB r.source_glob THEN i.source
        ELSE i.resolved_path
      END,
      'matched_via', 'import'
    )
  ) AS evidence_json
FROM imports i
JOIN banned_import_rules r
  ON i.file_path GLOB r.from_glob
 AND (i.source GLOB r.source_glob OR i.resolved_path GLOB r.source_glob)
LEFT JOIN suppressions sup
  ON sup.file_path = i.file_path
 AND sup.recipe_id = 'rule-violations'
 AND (sup.line_number = 0 OR sup.line_number = i.line_number)
WHERE sup.id IS NULL
UNION ALL
-- Barrel re-exports (`export … from "mod"`, `export * from "mod"`) never reach
-- `imports`, so read the specifier from `exports` directly, matching the same
-- `source OR resolved_path` pair the import branch above uses. `exports`
-- carries one row per exported name, so a wrapped multi-line
-- export { … } from "mod" yields several rows; `statement_line_start` is the
-- shared `export` keyword line, so `DISTINCT` collapses them into one row per
-- statement and the suppression check runs against that line.
SELECT DISTINCT
  e.file_path,
  e.statement_line_start AS line,
  e.statement_line_start AS line_start,
  r.name,
  'banned-import',
  CASE
    WHEN e.re_export_source GLOB r.source_glob THEN e.re_export_source
    ELSE e.re_export_resolved_path
  END,
  r.message,
  'banned_import_match',
  json_array(
    json_object(
      'rule_name', r.name,
      'kind', 'banned-import',
      'source_glob', r.source_glob,
      'matched_value', CASE
        WHEN e.re_export_source GLOB r.source_glob THEN e.re_export_source
        ELSE e.re_export_resolved_path
      END,
      'matched_via', 're-export'
    )
  )
FROM exports e
JOIN banned_import_rules r
  ON e.file_path GLOB r.from_glob
 AND (
   e.re_export_source GLOB r.source_glob
   OR e.re_export_resolved_path GLOB r.source_glob
 )
LEFT JOIN suppressions sup
  ON sup.file_path = e.file_path
 AND sup.recipe_id = 'rule-violations'
 AND (
   sup.line_number = 0
   OR sup.line_number = e.statement_line_start
 )
WHERE e.is_re_export = 1
  AND e.re_export_source IS NOT NULL
  AND e.statement_line_start IS NOT NULL
  AND sup.id IS NULL
UNION ALL
SELECT
  c.file_path,
  c.line_start,
  c.line_start,
  r.name,
  'banned-call',
  c.callee_name,
  r.message,
  'banned_call_match',
  json_array(
    json_object(
      'rule_name', r.name,
      'kind', 'banned-call',
      'callee_glob', r.callee_glob,
      'matched_value', c.callee_name
    )
  )
FROM calls c
JOIN banned_call_rules r
  ON c.file_path GLOB r.from_glob
 AND c.callee_name GLOB r.callee_glob
LEFT JOIN suppressions sup
  ON sup.file_path = c.file_path
 AND sup.recipe_id = 'rule-violations'
 AND (sup.line_number = 0 OR sup.line_number = c.line_start)
WHERE (c.provenance IS NULL OR c.provenance = 'ast')
  AND sup.id IS NULL
ORDER BY kind, rule_name, file_path, line;
