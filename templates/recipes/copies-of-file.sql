WITH params(target, include_imports, row_limit) AS (
  SELECT ?, ?, ?
),
pairs AS (
  SELECT
    g.token_length,
    a.line_start,
    a.line_end,
    b.file_path AS copy_file,
    b.line_start AS copy_line_start,
    b.line_end AS copy_line_end
  FROM params p
  JOIN clone_instances a ON a.file_path = p.target
  JOIN clone_groups g ON g.id = a.group_id AND (p.include_imports OR NOT g.is_imports)
  JOIN clone_instances b ON b.group_id = g.id AND b.id != a.id
)
SELECT *
FROM pairs x
WHERE NOT EXISTS (
  SELECT 1 FROM pairs y
  WHERE y.copy_file = x.copy_file
    AND y.token_length > x.token_length
    AND y.line_start <= x.line_start AND y.line_end >= x.line_end
    AND y.copy_line_start <= x.copy_line_start AND y.copy_line_end >= x.copy_line_end
)
ORDER BY token_length DESC, line_start, line_end, copy_file, copy_line_start, copy_line_end
LIMIT (SELECT row_limit FROM params);
