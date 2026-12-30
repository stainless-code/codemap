SELECT s.id, s.file_path, s.name, s.line_start, s.line_end,
       IIF(EXISTS (
         SELECT 1 FROM components c WHERE c.file_path = s.file_path AND c.name = s.name
       ), 'component', s.kind) AS kind
FROM json_each(?) wanted
CROSS JOIN symbols s ON s.name = wanted.value ->> 1 AND s.file_path = wanted.value ->> 0
WHERE s.is_exported = 1 AND s.scope_local_id = 0
ORDER BY s.line_start, s.id
