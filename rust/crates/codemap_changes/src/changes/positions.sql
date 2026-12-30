WITH functions AS MATERIALIZED (
  SELECT body_line_count, cognitive_complexity FROM symbols
  WHERE body_line_count IS NOT NULL AND file_path NOT IN (SELECT path FROM test_files)
),
measured AS (
  SELECT 'lines' AS measure, body_line_count AS value FROM functions
  UNION ALL
  SELECT 'complexity', cognitive_complexity FROM functions
),
positions AS (
  SELECT measure, value,
    SUM(COUNT(*)) OVER (PARTITION BY measure ORDER BY value) - COUNT(*) AS smaller
  FROM measured WHERE value IS NOT NULL GROUP BY measure, value
),
groups AS (
  SELECT measure, COUNT(value) AS compared FROM measured GROUP BY measure
)
-- Fewer functions than this give no share that says anything.
SELECT measure = 'lines', value,
  CASE WHEN compared >= 20 THEN 1000 * smaller / compared / 10.0 END
FROM positions JOIN groups USING (measure)
