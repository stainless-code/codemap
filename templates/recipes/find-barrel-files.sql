SELECT
  f.path AS file_path,
  (SELECT COUNT(*) FROM exports e WHERE e.file_path = f.path) AS re_exports,
  f.has_side_effects
FROM files f
WHERE f.is_barrel = 1
ORDER BY f.path;
