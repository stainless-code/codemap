-- `[`, `*` and `?` are escaped so that GLOB matches them as written.
WITH params(needle) AS (
  SELECT replace(replace(replace(?, '[', '[[]'), '*', '[*]'), '?', '[?]')
)
SELECT
  file_path,
  owner_name,
  owner_kind,
  position,
  name,
  type_text,
  default_text,
  is_rest,
  is_optional,
  line_start,
  column_start
FROM function_params
CROSS JOIN params
WHERE needle <> ''
  AND ' ' || type_text || ' '
    GLOB '*[^A-Za-z0-9_$]' || needle || '[^A-Za-z0-9_$]*'
ORDER BY file_path, owner_name, position;
