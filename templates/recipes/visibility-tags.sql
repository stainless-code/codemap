WITH params(visibility_tag, path_prefix, row_limit) AS (
  SELECT ?, ?, COALESCE(?, 100)
)
SELECT name, kind, visibility, file_path, line_start, signature, doc_comment
FROM symbols
CROSS JOIN params p
WHERE visibility IS NOT NULL
  AND (p.visibility_tag = '' OR visibility = p.visibility_tag)
  AND (p.path_prefix = '' OR substr(file_path, 1, length(p.path_prefix)) = p.path_prefix)
ORDER BY file_path ASC, line_start ASC, name ASC
LIMIT (SELECT row_limit FROM params)
