-- `imports` holds no barrel re-exports, no `import()` and no `import("x").T`. `exports` has one row
-- per exported name; `statement_line_start` is the line of their shared
-- `export` keyword, so `DISTINCT` leaves one row per statement.
WITH import_sites AS (
  SELECT
    file_path,
    line_number AS line,
    source,
    resolved_path AS target,
    'import' AS matched_via
  FROM imports
  UNION ALL
  SELECT DISTINCT
    file_path,
    statement_line_start,
    re_export_source,
    re_export_resolved_path,
    're-export'
  FROM exports
  WHERE is_re_export = 1
    AND re_export_source IS NOT NULL
    AND statement_line_start IS NOT NULL
  UNION ALL
  SELECT file_path, line_start, source_text, resolved_path, iif(source_kind = 'type', 'type', 'lazy')
  FROM dynamic_imports
  WHERE source_kind IN ('literal', 'type')
),
violations AS (
  SELECT
    s.file_path,
    s.line,
    b.name AS rule_name,
    'boundary' AS kind,
    s.target AS matched_value,
    s.matched_via,
    b.from_glob || ' must not import ' || b.to_glob AS message,
    'boundary_deny_match' AS reason,
    json_array(
      json_object(
        'rule_name', b.name,
        'kind', 'boundary',
        'from_glob', b.from_glob,
        'to_glob', b.to_glob,
        'matched_value', s.target,
        'matched_via', s.matched_via
      )
    ) AS evidence_json
  FROM import_sites s
  JOIN files target ON target.path = s.target
  JOIN boundary_rules b
    ON b.action = 'deny'
   AND s.file_path GLOB b.from_glob
   AND s.target GLOB b.to_glob
  UNION ALL
  SELECT
    s.file_path,
    s.line,
    r.name,
    'banned-import',
    CASE WHEN s.source GLOB r.source_glob THEN s.source ELSE s.target END,
    s.matched_via,
    r.message,
    'banned_import_match',
    json_array(
      json_object(
        'rule_name', r.name,
        'kind', 'banned-import',
        'source_glob', r.source_glob,
        'matched_value',
          CASE WHEN s.source GLOB r.source_glob THEN s.source ELSE s.target END,
        'matched_via', s.matched_via
      )
    )
  FROM import_sites s
  JOIN banned_import_rules r
    ON s.file_path GLOB r.from_glob
   AND (s.source GLOB r.source_glob OR s.target GLOB r.source_glob)
  UNION ALL
  SELECT
    c.file_path,
    c.line_start,
    r.name,
    'banned-call',
    c.callee_name,
    NULL,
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
  WHERE c.provenance IS NULL OR c.provenance = 'ast'
)
SELECT
  v.file_path,
  v.line,
  v.line AS line_start,
  v.rule_name,
  v.kind,
  v.matched_value,
  v.matched_via,
  v.message,
  v.reason,
  v.evidence_json
FROM violations v
-- Honors `// codemap-ignore-{next-line,file} rule-violations`.
LEFT JOIN suppressions sup
  ON sup.file_path = v.file_path
 AND sup.recipe_id = 'rule-violations'
 AND (sup.line_number = 0 OR sup.line_number = v.line)
WHERE sup.id IS NULL
  AND COALESCE(?, '') IN ('', v.kind)
ORDER BY v.kind, v.rule_name, v.file_path, v.line, v.matched_value;
