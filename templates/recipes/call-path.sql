WITH RECURSIVE
params("from", "to", max_depth, via_mode) AS (
  SELECT ?, ?, COALESCE(?, 10), COALESCE(?, 'calls')
),
-- Hops left to "to", walked backwards. UNION keeps one row per symbol and
-- depth, so the walk grows with symbols and edges and not with paths.
call_walk(node, hops_left) AS (
  SELECT p."to", 0
  FROM params p
  WHERE p.via_mode IN ('calls', 'all')
  UNION
  SELECT c.caller_name, cw.hops_left + 1
  FROM call_walk cw
  CROSS JOIN params p
  CROSS JOIN calls c ON c.callee_name = cw.node
  WHERE (c.provenance IS NULL OR c.provenance = 'ast')
    AND cw.hops_left + 1 < p.max_depth
    -- Only a direct self-call counts as a path from a symbol to itself.
    AND p."from" != p."to"
),
call_nearest AS (
  SELECT node, MIN(hops_left) AS hops_left
  FROM call_walk
  GROUP BY node
),
-- Forward again, always to the first callee by name that is one hop nearer.
call_route(hop, call_id, current, hops_left) AS (
  SELECT *
  FROM (
    SELECT 1, c.id, c.callee_name, n.hops_left
    FROM calls c
    JOIN call_nearest n ON n.node = c.callee_name
    CROSS JOIN params p
    WHERE c.caller_name = p."from"
      AND (c.provenance IS NULL OR c.provenance = 'ast')
    ORDER BY n.hops_left ASC, c.callee_name ASC, c.file_path ASC, c.id ASC
    LIMIT 1
  )
  UNION ALL
  SELECT cr.hop + 1, c.id, c.callee_name, cr.hops_left - 1
  FROM call_route cr
  JOIN calls c ON c.id = (
    SELECT next.id
    FROM calls next
    JOIN call_nearest n ON n.node = next.callee_name
    WHERE next.caller_name = cr.current
      AND (next.provenance IS NULL OR next.provenance = 'ast')
      AND n.hops_left = cr.hops_left - 1
    ORDER BY next.callee_name ASC, next.file_path ASC, next.id ASC
    LIMIT 1
  )
  WHERE cr.hops_left > 0
),
from_files AS (
  SELECT DISTINCT s.file_path
  FROM symbols s
  CROSS JOIN params p
  WHERE s.name = p."from"
),
to_files AS (
  SELECT DISTINCT s.file_path
  FROM symbols s
  CROSS JOIN params p
  WHERE s.name = p."to"
),
-- Same walk over files. A file that defines both symbols is walked under its
-- own goal, because a path that starts there may not count it as the end.
dep_walk(goal, node, hops_left) AS (
  SELECT
    CASE
      WHEN tf.file_path IN (SELECT ff.file_path FROM from_files ff)
        THEN tf.file_path
      ELSE ''
    END,
    tf.file_path,
    0
  FROM to_files tf
  CROSS JOIN params p
  WHERE p.via_mode = 'dependencies'
    OR (p.via_mode = 'all' AND NOT EXISTS (SELECT 1 FROM call_route))
  UNION
  SELECT dw.goal, d.from_path, dw.hops_left + 1
  FROM dep_walk dw
  CROSS JOIN params p
  CROSS JOIN dependencies d ON d.to_path = dw.node
  WHERE dw.hops_left + 1 < p.max_depth
),
dep_nearest AS (
  SELECT goal, node, MIN(hops_left) AS hops_left
  FROM dep_walk
  GROUP BY goal, node
),
dep_route(hop, start, previous, current, hops_left) AS (
  SELECT *
  FROM (
    SELECT 1, ff.file_path, d.from_path, d.to_path, n.hops_left
    FROM from_files ff
    JOIN dependencies d ON d.from_path = ff.file_path
    JOIN dep_nearest n ON n.node = d.to_path
    WHERE n.goal != ff.file_path OR n.hops_left = 0
    ORDER BY n.hops_left ASC, ff.file_path ASC, d.to_path ASC
    LIMIT 1
  )
  UNION ALL
  SELECT
    dr.hop + 1,
    dr.start,
    dr.current,
    (
      SELECT MIN(d.to_path)
      FROM dependencies d
      JOIN dep_nearest n ON n.node = d.to_path
      WHERE d.from_path = dr.current
        AND n.goal != dr.start
        AND n.hops_left = dr.hops_left - 1
    ),
    dr.hops_left - 1
  FROM dep_route dr
  WHERE dr.hops_left > 0
)
SELECT
  c.file_path,
  c.caller_name,
  c.callee_name,
  c.line_start,
  cr.hop,
  'calls' AS via
FROM call_route cr
JOIN calls c ON c.id = cr.call_id
UNION ALL
SELECT
  dr.previous,
  dr.previous,
  dr.current,
  0,
  dr.hop,
  'dependencies'
FROM dep_route dr
ORDER BY hop;
