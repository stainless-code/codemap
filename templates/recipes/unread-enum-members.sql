WITH RECURSIVE params(path_prefix, row_limit, include_uncertain) AS (
  SELECT ?, ?, ?
),
enums AS MATERIALIZED (
  SELECT id, file_path, name, parent_name, line_start, line_end, members
  FROM symbols
  CROSS JOIN params p
  WHERE kind = 'enum' AND members IS NOT NULL
    AND file_path NOT GLOB '*.d.*ts'
    AND substr(file_path, 1, length(p.path_prefix)) = p.path_prefix
),
-- An enum can be declared in several pieces.
pieces AS (
  SELECT e.id, o.id AS piece
  FROM enums e
  JOIN symbols o ON o.file_path = e.file_path AND o.name = e.name AND o.kind = 'enum'
    AND o.parent_name IS e.parent_name
),
mentions AS MATERIALIZED (
  SELECT e.id, r.id AS mention, r.file_path, r.name, r.kind,
    r.line_start, r.column_start, r.column_end
  FROM pieces e
  CROSS JOIN bindings b ON b.resolved_symbol_id = e.piece
  CROSS JOIN "references" r ON r.id = b.reference_id
),
-- `State.Open`, and `State["Open"]`
named_members AS MATERIALIZED (
  SELECT m.id, m.mention, r.name AS member
  FROM mentions m
  CROSS JOIN "references" r ON r.file_path = m.file_path AND r.line_start = m.line_start
    AND r.kind = 'member' AND r.column_start IN (m.column_end + 1, m.column_end + 2)
),
read_members AS MATERIALIZED (
  SELECT id, member FROM named_members
  UNION
  -- `enum State { Open, Default = Open }`: the name is there once more.
  SELECT e.id, r.name
  FROM enums e
  CROSS JOIN "references" r ON r.file_path = e.file_path
    AND r.line_start BETWEEN e.line_start AND e.line_end AND r.kind = 'value'
  GROUP BY e.id, r.name HAVING COUNT(*) > 1
),
public_files(file, depth) AS (
  SELECT file_path, 0 FROM package_entries
  WHERE file_path IS NOT NULL AND is_private = 0
  UNION
  SELECT e.re_export_resolved_path, w.depth + 1
  FROM public_files w
  JOIN exports e ON e.file_path = w.file
  WHERE e.name = '*' AND e.re_export_resolved_path IS NOT NULL AND w.depth < 20
),
public_names AS MATERIALIZED (
  SELECT DISTINCT
    COALESCE(c.to_file, e.file_path) AS file_path,
    COALESCE(c.to_name, e.re_export_imported_name, e.name) AS name
  FROM public_files w
  JOIN exports e ON e.file_path = w.file AND e.name <> '*'
  LEFT JOIN re_export_chains c ON c.from_file = e.file_path AND c.from_name = e.name
),
uncertain AS MATERIALIZED (
  SELECT
    e.id,
    CASE
      WHEN EXISTS (
        SELECT 1 FROM mentions m
        WHERE m.id = e.id AND m.kind = 'value'
          AND m.mention NOT IN (SELECT mention FROM named_members)
          -- An import and an export name the enum too.
          AND NOT EXISTS (
            SELECT 1 FROM import_specifiers s
            WHERE s.file_path = m.file_path
              AND (s.line = m.line_start AND s.column_start = m.column_start
                OR s.imported_line = m.line_start AND s.imported_column = m.column_start
                OR s.line = m.line_start AND s.specifier_column_start = m.column_start)
          )
          AND NOT EXISTS (
            SELECT 1 FROM exports x
            WHERE x.file_path = m.file_path AND x.line_start = m.line_start
              AND COALESCE(x.re_export_imported_name, x.name) = m.name
          )
      ) THEN 'enum_used_as_whole'
      WHEN EXISTS (
        SELECT 1 FROM "references" r WHERE r.name = e.name AND r.kind = 'member'
      ) THEN 'enum_used_as_whole'
      WHEN e.parent_name IS NULL AND EXISTS (
        SELECT 1 FROM import_specifiers s
        JOIN imports i ON i.id = s.import_id AND i.resolved_path IS NULL
        WHERE s.imported_name = e.name
      ) THEN 'import_leads_nowhere'
      WHEN EXISTS (
        SELECT 1 FROM import_only_uses u WHERE u.symbol_id = e.id
      ) THEN 'in_file_with_imports_only'
      WHEN EXISTS (
        SELECT 1 FROM public_names n WHERE n.file_path = e.file_path AND n.name = e.name
      ) THEN 'in_public_package'
    END AS why
  FROM enums e
)
SELECT
  e.name || '.' || json_extract(member.value, '$.name') AS name,
  json_extract(member.value, '$.value') AS value,
  e.file_path,
  COALESCE(
    (
      SELECT MIN(r.line_start) FROM "references" r
      WHERE r.file_path = e.file_path AND r.kind = 'value'
        AND r.line_start BETWEEN e.line_start AND e.line_end
        AND r.name = json_extract(member.value, '$.name')
    ),
    e.line_start
  ) AS line_start,
  CASE
    WHEN u.why IS NULL THEN 'no'
    WHEN u.why IN ('enum_used_as_whole', 'import_leads_nowhere') THEN 'possibly'
    ELSE 'unknown'
  END AS used,
  u.why
FROM enums e
CROSS JOIN params p
JOIN uncertain u ON u.id = e.id
JOIN json_each(e.members) member
WHERE (p.include_uncertain OR u.why IS NULL)
  AND NOT EXISTS (
    SELECT 1 FROM read_members r
    WHERE r.id = e.id AND r.member = json_extract(member.value, '$.name')
  )
ORDER BY u.why IS NOT NULL, e.file_path, line_start, name
LIMIT (SELECT row_limit FROM params);
