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
      END
    )
  ) AS evidence_json
FROM imports i
JOIN banned_import_rules r
  ON i.file_path GLOB r.from_glob
 AND (i.source GLOB r.source_glob OR i.resolved_path GLOB r.source_glob)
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
WHERE (c.provenance IS NULL OR c.provenance = 'ast')
ORDER BY kind, rule_name, file_path, line;
