WITH params(row_limit) AS (
  SELECT COALESCE(?, 10)
)
SELECT d.from_path,
  COUNT(*) AS deps,
  (SELECT GROUP_CONCAT(to_path, ' | ')
   FROM (SELECT to_path FROM dependencies d2 WHERE d2.from_path = d.from_path ORDER BY to_path ASC LIMIT 5))
    AS sample_targets
FROM dependencies d
CROSS JOIN params p
GROUP BY d.from_path
ORDER BY deps DESC, d.from_path ASC
LIMIT (SELECT row_limit FROM params)
