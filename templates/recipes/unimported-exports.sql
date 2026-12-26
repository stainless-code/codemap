-- Exports with no resolved importer, including consumers through barrels.
-- Incomplete or unconsumed barrel paths and unresolved named imports are
-- evidence for review. Default exports are skipped as possible entry points.
WITH params(path_prefix, row_limit) AS (
  SELECT ?, ?
),
resolved_specifiers AS (
  SELECT i.resolved_path, s.imported_name, s.kind
  FROM imports i
  JOIN import_specifiers s ON s.import_id = i.id
  WHERE i.resolved_path IS NOT NULL
    AND s.kind != 'side-effect'
  UNION
  SELECT resolved_path, '*', 'lazy'
  FROM dynamic_imports
  WHERE resolved_path IS NOT NULL
),
used_exports AS (
  SELECT e.id
  FROM resolved_specifiers s
  JOIN exports e ON e.file_path = s.resolved_path
   AND (
     s.kind = 'namespace'
     OR (s.kind = 'lazy' AND e.kind != 'type')
     OR e.name = s.imported_name
   )
  UNION
  SELECT e.id
  FROM resolved_specifiers s
  JOIN re_export_chains r ON r.from_file = s.resolved_path
   AND (s.kind IN ('namespace', 'lazy') OR r.from_name = s.imported_name)
   AND r.truncated = 0
  JOIN exports e ON e.file_path = r.to_file
   AND COALESCE(e.re_export_imported_name, e.name) = r.to_name
   AND e.is_re_export = 0
   AND (s.kind != 'lazy' OR e.kind != 'type')
),
unresolved_specifiers AS MATERIALIZED (
  SELECT i.file_path, i.source, s.imported_name
  FROM imports i
  JOIN import_specifiers s ON s.import_id = i.id
  WHERE i.resolved_path IS NULL
    AND s.kind = 'named'
),
entry_files AS MATERIALIZED (
  SELECT path, rule FROM framework_entry_files
),
unimported AS (
  -- File-scope suppressions only — `exports` has no line_number column.
  SELECT
    e.name,
    e.kind,
    e.file_path,
    e.is_default,
    e.re_export_source,
    COALESCE(e.re_export_imported_name, e.name) AS local_name
  FROM exports e
  CROSS JOIN params p
  LEFT JOIN suppressions s
    ON s.file_path = e.file_path
   AND s.recipe_id = 'unimported-exports'
   AND s.line_number = 0
  WHERE e.id NOT IN (SELECT id FROM used_exports)
    AND e.is_default = 0
    AND e.kind != 're-export'
    AND s.id IS NULL
    AND substr(e.file_path, 1, length(p.path_prefix)) = p.path_prefix
),
-- Cut the list before the costly evidence of each row.
listed AS MATERIALIZED (
  SELECT
    u.*,
    EXISTS (
      SELECT 1
      FROM symbols s
      JOIN bindings b ON b.resolved_symbol_id = s.id
      JOIN "references" r ON r.id = b.reference_id
      WHERE s.file_path = u.file_path
        AND s.name = u.local_name
        AND s.parent_name IS NULL
        AND r.file_path = s.file_path
        AND r.is_write = 0
        AND r.line_start NOT BETWEEN s.line_start AND s.line_end
        AND NOT EXISTS (
          SELECT 1 FROM exports e
          WHERE e.file_path = r.file_path
            AND e.is_re_export = 0
            AND (
              (e.local_line = r.line_start AND e.local_column = r.column_start)
              OR (e.line_start = r.line_start AND e.column_start = r.column_start)
            )
        )
    ) AS used_in_file,
    ef.path IS NOT NULL AS is_entry_file,
    ef.rule AS entry_rule
  FROM unimported u
  LEFT JOIN entry_files ef ON ef.path = u.file_path
  ORDER BY is_entry_file, used_in_file, u.file_path, u.name
  LIMIT (SELECT row_limit FROM params)
)
SELECT
  u.name,
  u.kind,
  u.file_path,
  u.is_default,
  u.re_export_source,
  u.used_in_file,
  u.is_entry_file,
  u.entry_rule,
  CASE
    WHEN EXISTS (
      SELECT 1
      FROM re_export_chains r
      WHERE r.to_file = u.file_path
        AND r.to_name = u.name
    )
    THEN 'reexport_chain_possible'
    WHEN EXISTS (
      SELECT 1
      FROM unresolved_specifiers
      WHERE imported_name = u.name
    )
    THEN 'unresolved_import_blind_spot'
    ELSE 'no_direct_import'
  END AS reason,
  CASE
    WHEN EXISTS (
      SELECT 1
      FROM re_export_chains r
      WHERE r.to_file = u.file_path
        AND r.to_name = u.name
    )
    THEN COALESCE(
      (
        SELECT
          CASE
            WHEN chain_total > 3
            THEN json_insert(chain_hops, '$[#]', json_object('truncated', json('true')))
            ELSE chain_hops
          END
        FROM (
          SELECT
            (
              SELECT COUNT(*)
              FROM re_export_chains r
              WHERE r.to_file = u.file_path
                AND r.to_name = u.name
            ) AS chain_total,
            COALESCE(
              (
                SELECT json_group_array(
                  json_object(
                    'kind',
                    'reexport',
                    'from_file',
                    from_file,
                    'to_file',
                    to_file,
                    'hops',
                    hops,
                    'truncated',
                    truncated
                  )
                )
                FROM (
                  SELECT r.from_file, r.to_file, r.hops, r.truncated
                  FROM re_export_chains r
                  WHERE r.to_file = u.file_path
                    AND r.to_name = u.name
                  ORDER BY r.from_file, r.hops
                  LIMIT 3
                )
              ),
              '[]'
            ) AS chain_hops
        )
      ),
      '[]'
    )
    WHEN EXISTS (
      SELECT 1
      FROM unresolved_specifiers
      WHERE imported_name = u.name
    )
    THEN COALESCE(
      (
        SELECT
          CASE
            WHEN hop_total > 3
            THEN json_insert(unresolved_hops, '$[#]', json_object('truncated', json('true')))
            ELSE unresolved_hops
          END
        FROM (
          SELECT
            (
              SELECT COUNT(*)
              FROM unresolved_specifiers
              WHERE imported_name = u.name
            ) AS hop_total,
            COALESCE(
              (
                SELECT json_group_array(
                  json_object(
                    'kind',
                    'unresolved_import',
                    'file_path',
                    file_path,
                    'source',
                    source,
                    'specifier',
                    specifier
                  )
                )
                FROM (
                  SELECT file_path, source, imported_name AS specifier
                  FROM unresolved_specifiers
                  WHERE imported_name = u.name
                  ORDER BY file_path, source, specifier
                  LIMIT 3
                )
              ),
              '[]'
            ) AS unresolved_hops
        )
      ),
      '[]'
    )
    ELSE '[]'
  END AS evidence_json
FROM listed u
ORDER BY u.is_entry_file, u.used_in_file, u.file_path, u.name
