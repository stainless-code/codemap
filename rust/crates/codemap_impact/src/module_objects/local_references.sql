SELECT r.id, r.file_path, r.line_start, r.column_start, r.name,
       r.kind = 'type' AS is_type,
       NOT {not_closing_tag} AS is_closing_tag,
       json_extract(wanted.value, '$[2]') AS local_symbol_id, r.taken_members
FROM json_each(?) wanted
CROSS JOIN "references" r ON r.name = json_extract(wanted.value, '$[1]')
  AND r.file_path = json_extract(wanted.value, '$[0]') AND r.kind != 'member' AND r.is_write = 0
CROSS JOIN bindings b ON b.reference_id = r.id
  AND CASE WHEN json_extract(wanted.value, '$[2]') IS NULL
    THEN b.resolution_kind IN ('imported', 're-exported')
    ELSE b.resolved_symbol_id = json_extract(wanted.value, '$[2]') END
LEFT JOIN symbols t ON t.id = b.resolved_symbol_id
WHERE (t.name_line, t.name_column_start) IS NOT (r.line_start, r.column_start)
  AND {not_import_or_export}
