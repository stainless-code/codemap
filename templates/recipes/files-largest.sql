SELECT path AS file_path, line_count, size, language
FROM files
WHERE language IN ('ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs', 'vue', 'css', 'sh', 'python', 'go', 'rust', 'java')
  AND path NOT GLOB '.yarn/*'
  AND path NOT GLOB '*/.yarn/*'
ORDER BY line_count DESC, path ASC
LIMIT ?
