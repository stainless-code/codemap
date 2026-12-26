WITH params(min_crap, min_complexity, max_coverage, row_limit) AS (
  SELECT ?, ?, ?, ?
),
scored AS (
  SELECT
    s.name,
    s.kind,
    s.parent_name,
    s.file_path,
    s.line_start,
    s.line_end,
    s.complexity,
    c.coverage_pct,
    ROUND(
      s.complexity * s.complexity * POWER(1 - c.coverage_pct / 100.0, 3)
      + s.complexity,
      2
    ) AS crap_score
  FROM symbols s
  CROSS JOIN coverage c
    ON c.file_path = s.file_path
   AND c.name = s.name
   AND c.line_start = s.line_start
  WHERE s.complexity IS NOT NULL
)
SELECT s.*
FROM scored s
CROSS JOIN params p
WHERE s.crap_score >= p.min_crap
  AND s.complexity >= p.min_complexity
  AND s.coverage_pct <= p.max_coverage
ORDER BY s.crap_score DESC, s.complexity DESC, s.file_path, s.name, s.line_start
LIMIT (SELECT row_limit FROM params)
