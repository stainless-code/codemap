WITH RECURSIVE
params("from", "to", max_depth, via_mode) AS (
  SELECT ?, ?, COALESCE(?, 10), COALESCE(?, 'calls')
),
-- Definitions that a bare name can mean, also from another file. Members, that is
-- functions in an object, a class field or behind `x.y =`, have their own scope.
-- By the name alone, any function called `run` would be on the way.
followed_calls AS NOT MATERIALIZED (
  SELECT * FROM calls WHERE file_path NOT IN (SELECT path FROM structure_only_files)
),
declared(name, file_path) AS NOT MATERIALIZED (
  SELECT s.name, s.file_path
  FROM symbols s
  WHERE s.kind IN ('function', 'class', 'method')
    -- An abstract method has no body to go on from.
    AND NOT (s.kind = 'method' AND s.body_line_count IS NULL)
    AND NOT (
      s.kind = 'method'
      AND EXISTS (
        SELECT 1
        FROM scopes own
        WHERE own.file_path = s.file_path
          AND own.local_id = s.scope_local_id
          AND own.kind = 'method'
      )
    )
),
members(id) AS NOT MATERIALIZED (
  SELECT s.id
  FROM symbols s
  JOIN scopes own
    ON own.file_path = s.file_path AND own.local_id = s.scope_local_id
      AND own.kind = 'method'
  WHERE s.kind IN ('method', 'getter', 'setter', 'property')
),
-- Whether the project itself has something with the name "to". A parameter is no
-- definition, and neither is a constant that holds a library's function.
to_is_own(yes) AS MATERIALIZED (
  SELECT EXISTS (
    SELECT 1
    FROM symbols s
    JOIN params p ON s.name = p."to"
    WHERE s.kind != 'param'
      AND NOT EXISTS (
        SELECT 1
        FROM followed_calls c
        WHERE c.callee_symbol_id = s.id AND c.callee_resolution_kind = 'library'
      )
  )
),
-- A node is one definition: its name, file and symbol. The symbol is 0 for a caller
-- that has none, such as a file's top level. A NULL file stands for every
-- definition of the name, which only "to" can.
-- A call leads to the definition it resolves to, and a `creates` link to the member
-- of an object that the caller creates. An unresolved call leads to each definition
-- in its own file. From other files it counts only when no second file defines the
-- name, or when it is an import the index can't follow, and never when the
-- definition is a member. A name imported from a library leads to no definition.
-- Each arm looks its calls up by index, so that thousands of files with one name
-- don't each read all the calls of that name. For the same reason the calls from
-- other files are followed once per name, from a row whose file is ''.
-- Hops left to "to", walked backwards. UNION keeps one row per node and depth,
-- so the walk grows with symbols and edges and not with paths.
call_walk(node, file, symbol, hops_left) AS (
  SELECT p."to", NULL, 0, 0
  FROM params p
  WHERE p.via_mode IN ('calls', 'all')
  UNION
  SELECT
    c.caller_name, c.file_path, COALESCE(c.caller_symbol_id, 0),
    cw.hops_left + 1
  FROM call_walk cw
  CROSS JOIN params p
  CROSS JOIN followed_calls c ON c.callee_name = cw.node
  LEFT JOIN symbols r ON r.id = c.callee_symbol_id
  WHERE cw.file IS NULL
    AND (r.id IS NULL OR r.kind NOT IN ('function', 'class') OR r.name = cw.node)
    AND (
      c.callee_resolution_kind IS NOT 'library'
      OR NOT (SELECT yes FROM to_is_own)
    )
    AND cw.hops_left + 1 < p.max_depth
    -- Only a direct self-call counts as a path from a symbol to itself.
    AND p."from" != p."to"
  UNION
  -- Resolved calls to any definition, under whatever name: an alias, `ns.name`,
  -- `this.name`.
  SELECT
    c.caller_name, c.file_path, COALESCE(c.caller_symbol_id, 0),
    cw.hops_left + 1
  FROM call_walk cw
  CROSS JOIN params p
  CROSS JOIN symbols d ON d.name = cw.node
    AND (
      d.kind IN ('function', 'class', 'method', 'getter', 'setter', 'property')
      -- `constructor(private save: () => void)` declares a property.
      OR d.class_scope_id IS NOT NULL
    )
  CROSS JOIN followed_calls c ON c.callee_symbol_id = d.id
  WHERE cw.file IS NULL
    AND (c.provenance IS NULL OR c.provenance = 'ast')
    AND cw.hops_left + 1 < p.max_depth
    AND p."from" != p."to"
  UNION
  SELECT
    c.caller_name, c.file_path, COALESCE(c.caller_symbol_id, 0),
    cw.hops_left + 1
  FROM call_walk cw
  CROSS JOIN params p
  CROSS JOIN followed_calls c ON c.callee_symbol_id = cw.symbol
  WHERE cw.symbol != 0
    AND cw.hops_left + 1 < p.max_depth
  UNION
  SELECT
    c.caller_name, c.file_path, COALESCE(c.caller_symbol_id, 0),
    cw.hops_left + 1
  FROM call_walk cw
  CROSS JOIN params p
  CROSS JOIN followed_calls c ON c.callee_name = cw.node AND c.file_path = cw.file
  LEFT JOIN symbols r ON r.id = c.callee_symbol_id
  WHERE (c.provenance IS NULL OR c.provenance = 'ast')
    AND (r.id IS NULL OR r.kind NOT IN ('function', 'class'))
    AND c.callee_resolution_kind IS NOT 'library'
    AND cw.hops_left + 1 < p.max_depth
  UNION
  SELECT cw.node, '', 0, cw.hops_left
  FROM call_walk cw
  WHERE cw.file != ''
    AND NOT EXISTS (SELECT 1 FROM members m WHERE m.id = cw.symbol)
  UNION
  SELECT
    c.caller_name, c.file_path, COALESCE(c.caller_symbol_id, 0),
    cw.hops_left + 1
  FROM call_walk cw
  CROSS JOIN params p
  CROSS JOIN followed_calls c ON c.callee_name = cw.node
  LEFT JOIN symbols r ON r.id = c.callee_symbol_id
  WHERE cw.file = ''
    AND (c.provenance IS NULL OR c.provenance = 'ast')
    AND (r.id IS NULL OR r.kind NOT IN ('function', 'class'))
    AND c.callee_resolution_kind IS NOT 'library'
    AND cw.hops_left + 1 < p.max_depth
    AND (
      (
        c.callee_symbol_id IS NULL
        AND c.callee_resolution_kind IN ('imported', 're-exported')
      )
      -- Stops at the first pair of files.
      OR NOT EXISTS (
        SELECT 1
        FROM declared d
        CROSS JOIN declared e ON e.name = d.name AND e.file_path > d.file_path
        WHERE d.name = cw.node
      )
    )
),
call_nearest AS (
  SELECT node, file, symbol, MIN(hops_left) AS hops_left
  FROM call_walk
  WHERE file IS NULL OR file != ''
  GROUP BY node, file, symbol
),
name_nearest AS (
  SELECT node, file, symbol, MIN(hops_left) AS hops_left
  FROM call_nearest cn
  WHERE file IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM members m WHERE m.id = cn.symbol)
  GROUP BY node
),
-- The calls that lead one hop nearer, by the same rules.
call_step(
  id, caller, file, symbol, callee, next_node, next_file, next_symbol, hops_left
) AS (
  SELECT
    c.id, c.caller_name, c.file_path, COALESCE(c.caller_symbol_id, 0),
    c.callee_name, n.node, n.file, n.symbol, n.hops_left + 1
  FROM call_nearest n
  CROSS JOIN followed_calls c ON c.callee_name = n.node
  LEFT JOIN symbols r ON r.id = c.callee_symbol_id
  WHERE n.file IS NULL
    AND (r.id IS NULL OR r.kind NOT IN ('function', 'class') OR r.name = n.node)
    AND (
      c.callee_resolution_kind IS NOT 'library'
      OR NOT (SELECT yes FROM to_is_own)
    )
  UNION ALL
  SELECT
    c.id, c.caller_name, c.file_path, COALESCE(c.caller_symbol_id, 0),
    c.callee_name, n.node, n.file, n.symbol, n.hops_left + 1
  FROM call_nearest n
  CROSS JOIN symbols d ON d.name = n.node
    AND (
      d.kind IN ('function', 'class', 'method', 'getter', 'setter', 'property')
      -- `constructor(private save: () => void)` declares a property.
      OR d.class_scope_id IS NOT NULL
    )
  CROSS JOIN followed_calls c ON c.callee_symbol_id = d.id
  WHERE n.file IS NULL
    AND (c.provenance IS NULL OR c.provenance = 'ast')
  UNION ALL
  SELECT
    c.id, c.caller_name, c.file_path, COALESCE(c.caller_symbol_id, 0),
    c.callee_name, n.node, n.file, n.symbol, n.hops_left + 1
  FROM call_nearest n
  CROSS JOIN followed_calls c ON c.callee_symbol_id = n.symbol
  WHERE n.symbol != 0
  UNION ALL
  SELECT
    c.id, c.caller_name, c.file_path, COALESCE(c.caller_symbol_id, 0),
    c.callee_name, n.node, n.file, n.symbol, n.hops_left + 1
  FROM call_nearest n
  CROSS JOIN followed_calls c ON c.callee_name = n.node AND c.file_path = n.file
  LEFT JOIN symbols r ON r.id = c.callee_symbol_id
  WHERE (c.provenance IS NULL OR c.provenance = 'ast')
    AND (r.id IS NULL OR r.kind NOT IN ('function', 'class'))
    AND c.callee_resolution_kind IS NOT 'library'
  UNION ALL
  SELECT
    c.id, c.caller_name, c.file_path, COALESCE(c.caller_symbol_id, 0),
    c.callee_name, n.node, n.file, n.symbol, n.hops_left + 1
  FROM name_nearest n
  CROSS JOIN followed_calls c ON c.callee_name = n.node
  LEFT JOIN symbols r ON r.id = c.callee_symbol_id
  WHERE (c.provenance IS NULL OR c.provenance = 'ast')
    AND (r.id IS NULL OR r.kind NOT IN ('function', 'class'))
    AND c.callee_resolution_kind IS NOT 'library'
    AND (
      (
        c.callee_symbol_id IS NULL
        AND c.callee_resolution_kind IN ('imported', 're-exported')
      )
      OR NOT EXISTS (
        SELECT 1
        FROM declared d
        CROSS JOIN declared e ON e.name = d.name AND e.file_path > d.file_path
        WHERE d.name = n.node
      )
    )
),
-- The best step from each node, and the best first step under the key ''. Both come
-- from one read of `call_step`: SQLite 3.54 takes at most 1,000 tables in a query
-- after it has put every CTE in the places that name it.
call_best(
  caller, file, symbol, hops_left, id, next_node, next_file, next_symbol, next_hops,
  choice
) AS (
  SELECT
    s.caller,
    CASE k.is_first WHEN 1 THEN '' ELSE s.file END,
    CASE k.is_first WHEN 1 THEN 0 ELSE s.symbol END,
    CASE k.is_first WHEN 1 THEN -1 ELSE s.hops_left END,
    s.id, s.next_node, s.next_file, s.next_symbol, s.hops_left - 1,
    ROW_NUMBER() OVER (
      PARTITION BY
        s.caller, k.is_first,
        CASE k.is_first WHEN 1 THEN '' ELSE s.file END,
        CASE k.is_first WHEN 1 THEN 0 ELSE s.symbol END,
        CASE k.is_first WHEN 1 THEN 0 ELSE s.hops_left END
      ORDER BY s.hops_left, s.callee, s.file, s.id
    )
  FROM call_step s
  CROSS JOIN params p
  CROSS JOIN (SELECT 0 AS is_first UNION ALL SELECT 1) k
  WHERE k.is_first = 0
    OR (
      s.caller = p."from"
      -- From a name to itself, the call has to stay in the caller's file.
      AND (
        p."from" != p."to"
        OR EXISTS (
          SELECT 1
          FROM followed_calls c
          LEFT JOIN symbols r ON r.id = c.callee_symbol_id
          WHERE c.id = s.id
            AND c.provenance IS NOT 'creates'
            AND CASE
              WHEN r.kind IN ('function', 'class') THEN r.file_path = c.file_path
              ELSE c.callee_symbol_id IS NOT NULL
                OR COALESCE(c.callee_resolution_kind, '')
                  NOT IN ('imported', 're-exported', 'library')
            END
        )
      )
    )
),
-- Forward again, always to the first callee by name that is one hop nearer.
call_route(hop, call_id, node, file, symbol, hops_left) AS (
  SELECT 0, NULL, p."from", '', 0, -1
  FROM params p
  UNION ALL
  SELECT cr.hop + 1, s.id, s.next_node, s.next_file, s.next_symbol, s.next_hops
  FROM call_route cr
  JOIN call_best s
    ON s.caller = cr.node
   AND s.file = cr.file
   AND s.symbol = cr.symbol
   AND s.hops_left = cr.hops_left
   AND s.choice = 1
  WHERE cr.hops_left != 0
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
    OR (p.via_mode = 'all' AND NOT EXISTS (SELECT 1 FROM call_route WHERE hop = 1))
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
  CASE c.provenance WHEN 'creates' THEN 'creates' ELSE 'calls' END AS via
FROM call_route cr
JOIN followed_calls c ON c.id = cr.call_id
UNION ALL
SELECT
  dr.previous,
  dr.previous,
  dr.current,
  NULL,
  dr.hop,
  'dependencies'
FROM dep_route dr
ORDER BY hop;
