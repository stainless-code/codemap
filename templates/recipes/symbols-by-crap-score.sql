-- CRAP score over ingested coverage only:
-- CC^2 * (1 - coverage_pct/100)^3 + CC  (CC = symbols.complexity).
-- Without a coverage row for a symbol, coverage_pct and crap_score are NULL:
-- the score is not measured, and no static substitute stands in for it.
WITH params(min_crap, min_complexity, max_coverage, row_limit) AS (
  SELECT COALESCE(?, 30), COALESCE(?, 1), COALESCE(?, 100), COALESCE(?, 50)
),
scored AS (
  SELECT
    s.name,
    s.kind,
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
  LEFT JOIN coverage c
    ON c.file_path = s.file_path
   AND c.name = s.name
   AND c.line_start = s.line_start
  WHERE s.complexity IS NOT NULL
)
SELECT
  s.name,
  s.kind,
  s.file_path,
  s.line_start,
  s.line_end,
  s.complexity,
  s.coverage_pct,
  s.crap_score
FROM scored s
CROSS JOIN params p
WHERE s.crap_score >= p.min_crap
  AND s.complexity >= p.min_complexity
  AND s.coverage_pct <= p.max_coverage
ORDER BY s.crap_score DESC, s.complexity DESC, s.file_path, s.name, s.line_start
LIMIT (SELECT row_limit FROM params)
