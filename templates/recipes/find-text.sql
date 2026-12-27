WITH params(text, regex, ignore_case, whole_word, "in", outside, code_only) AS (
  SELECT ?, ?, ?, ?, ?, rtrim(?, '/'), ?
)
SELECT
  h.file_path,
  h.line_start,
  h.symbol_name,
  h.section,
  CASE
    WHEN length(h.text) <= 200 THEN trim(h.text, ' ' || char(9))
    ELSE substr(h.text, max(1, h.column_start - 40), 200)
  END AS text
FROM hits h
CROSS JOIN params p
WHERE (
    p.outside = ''
    OR substr(h.file_path, 1, length(p.outside) + 1) <> p.outside || '/'
  )
  AND (p.code_only = 0 OR h.section = 'code')
ORDER BY h.file_path, h.line_start;
