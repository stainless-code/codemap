WITH RECURSIVE
params(name, max_depth, kind_filter) AS (
  SELECT ?, COALESCE(?, 1), ?
),
-- UNION keeps one row per symbol and depth, so the walk grows with symbols and
-- calls and not with paths.
call_walk(sym, depth) AS (
  SELECT p.name, 0
  FROM params p
  UNION
  SELECT c.callee_name, cw.depth + 1
  FROM call_walk cw
  CROSS JOIN params p
  CROSS JOIN calls c ON c.caller_name = cw.sym
  WHERE (c.provenance IS NULL OR c.provenance IN ('ast', 'creates'))
    AND cw.depth < p.max_depth
  UNION
  SELECT c.caller_name, cw.depth + 1
  FROM call_walk cw
  CROSS JOIN params p
  CROSS JOIN calls c ON c.callee_name = cw.sym
  WHERE (c.provenance IS NULL OR c.provenance IN ('ast', 'creates'))
    AND cw.depth < p.max_depth
  UNION
  -- `this.name()` and `super.name()` are stored as written; the symbol has the name.
  SELECT m.name, cw.depth + 1
  FROM call_walk cw
  CROSS JOIN params p
  CROSS JOIN calls c ON c.caller_name = cw.sym
  CROSS JOIN symbols m ON m.id = c.callee_symbol_id
  WHERE c.this_class_scope_id IS NOT NULL
    AND cw.depth < p.max_depth
  UNION
  SELECT c.caller_name, cw.depth + 1
  FROM call_walk cw
  CROSS JOIN params p
  CROSS JOIN symbols m ON m.name = cw.sym
  CROSS JOIN calls c ON c.callee_symbol_id = m.id
  WHERE c.this_class_scope_id IS NOT NULL
    AND cw.depth < p.max_depth
),
-- The center symbol stays at depth 0 here, so call_neighbors leaves it out.
call_nearest AS (
  SELECT sym, MIN(depth) AS depth
  FROM call_walk
  GROUP BY sym
),
call_neighbors AS (
  SELECT
    cw.sym,
    cw.depth,
    CASE
      WHEN EXISTS (
        SELECT 1
        FROM calls c
        CROSS JOIN params p
        LEFT JOIN symbols m ON m.id = c.callee_symbol_id
        WHERE (c.provenance IS NULL OR c.provenance = 'ast')
          AND c.caller_name = p.name
          AND (
            c.callee_name = cw.sym
            OR (c.this_class_scope_id IS NOT NULL AND m.name = cw.sym)
          )
          AND cw.depth = 1
      ) THEN 'callee'
      WHEN EXISTS (
        SELECT 1
        FROM calls c
        CROSS JOIN params p
        WHERE (c.provenance IS NULL OR c.provenance = 'ast')
          AND c.callee_name = p.name
          AND c.caller_name = cw.sym
          AND cw.depth = 1
      ) OR EXISTS (
        SELECT 1
        FROM params p
        CROSS JOIN symbols m ON m.name = p.name
        CROSS JOIN calls c ON c.callee_symbol_id = m.id
        WHERE c.this_class_scope_id IS NOT NULL
          AND c.caller_name = cw.sym
          AND cw.depth = 1
      ) THEN 'caller'
      ELSE 'indirect'
    END AS edge,
    'calls' AS via
  FROM call_nearest cw
  CROSS JOIN params p
  WHERE cw.depth > 0
    AND cw.depth <= p.max_depth
),
seed_files AS (
  SELECT DISTINCT s.file_path
  FROM symbols s
  CROSS JOIN params p
  WHERE s.name = p.name
),
dep_neighbors AS (
  SELECT
    e.name AS sym,
    1 AS depth,
    'depends_on' AS edge,
    'dependencies' AS via
  FROM exports e
  JOIN dependencies d ON d.to_path = e.file_path
  JOIN seed_files sf ON d.from_path = sf.file_path
  CROSS JOIN params p
  WHERE p.max_depth >= 1
  UNION
  SELECT
    e.name,
    1,
    'depended_on_by',
    'dependencies'
  FROM exports e
  JOIN dependencies d ON d.from_path = e.file_path
  JOIN seed_files sf ON d.to_path = sf.file_path
  CROSS JOIN params p
  WHERE p.max_depth >= 1
),
neighbors AS (
  SELECT sym, depth, edge, via FROM call_neighbors
  UNION ALL
  SELECT sym, depth, edge, via FROM dep_neighbors
)
SELECT DISTINCT
  s.name,
  s.kind,
  s.file_path,
  s.line_start,
  s.line_end,
  s.signature,
  n.edge,
  n.depth,
  n.via
FROM neighbors n
JOIN symbols s ON s.name = n.sym
CROSS JOIN params p
WHERE (p.kind_filter IS NULL OR s.kind = p.kind_filter)
ORDER BY n.depth ASC, n.edge ASC, s.file_path ASC, s.line_start ASC;
