WITH params(row_limit) AS (
  SELECT COALESCE(?, 20)
)
SELECT path, line_count, size, language
FROM files
CROSS JOIN params p
WHERE language IN ('ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs', 'css', 'sh')
  AND path NOT GLOB '.yarn/*'
  AND path NOT GLOB '*/.yarn/*'
ORDER BY line_count DESC, path ASC
LIMIT (SELECT row_limit FROM params)
