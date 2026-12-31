SELECT wanted.key AS name, (
  SELECT json_group_array(json_array(call_id, file_path, line_start)) FROM (
    SELECT c.id AS call_id, f.path AS file_path, r.line_start FROM main."references" r
    CROSS JOIN file_numbers f ON f.id = r.file
    LEFT JOIN main.calls c ON c.file = r.file
      AND c.line_start = r.line_start AND c.column_start = r.column_start
    WHERE r.name = wanted.key AND r.kind = 'member' AND r.is_write = 0
      {in_same_language}
      -- In Go and Rust, the type of an object is written down: it is one of another
      -- project.
      AND (c.callee_resolution_kind IS NOT 'library' OR f.path NOT GLOB '*.go' AND f.path NOT GLOB '*.rs')
      AND (c.callee_symbol_id IS NULL
        OR wanted.value AND {is_of_replaceable_member})
      AND (c.id IS NOT NULL OR r.id NOT IN (SELECT value FROM json_each(?)))
      AND (r.receiver_type IS NULL OR r.id NOT IN (SELECT reference_id FROM bindings))
      AND (c.id IS NULL OR c.id NOT IN (SELECT value FROM json_each(?)))
    LIMIT {limit}
  )
) AS uses
FROM json_each(?) wanted
