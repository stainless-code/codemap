WITH
params(places) AS (SELECT COALESCE(?, 0)),
-- In Python, the decorator `@deprecated("…")`, and `.. deprecated::` in a text.
marked(symbol_id, decorator_id) AS MATERIALIZED (
  SELECT d.target_symbol_id, MIN(d.id)
  FROM files f
  CROSS JOIN decorators d ON d.file_path = f.path
  WHERE f.language IN ('python','go','rust')
    AND (d.name = 'deprecated' OR d.name GLOB '*.deprecated')
  GROUP BY d.target_symbol_id
  UNION
  SELECT s.id, NULL
  FROM files f
  CROSS JOIN symbols s ON s.file_path = f.path
  WHERE f.language IN ('python','go','rust') AND s.doc_comment LIKE '%.. deprecated::%'
),
-- A tag counts when it starts a word, as the TypeScript compiler reads it, so
-- "Old. @deprecated" does and a backticked mention does not.
tagged AS MATERIALIZED (
  SELECT
    s.id, s.name, s.kind, s.file_path, s.line_start, s.scope_local_id, s.signature,
    s.is_exported, s.is_default_export, s.parent_name,
    COALESCE(s.doc_comment, '') || COALESCE((
      SELECT iif(s.doc_comment IS NULL, '', char(10)) || '@deprecated ' || COALESCE(d.args_text, '')
      FROM marked m JOIN decorators d ON d.id = m.decorator_id
      WHERE m.symbol_id = s.id
    ), '') AS doc_comment,
    s.kind IN ('method', 'property', 'getter', 'setter')
      OR EXISTS (
        SELECT 1 FROM symbols n
        WHERE n.file_path = s.file_path AND n.kind = 'namespace' AND n.name = s.parent_name
      ) AS is_member
  FROM symbols s
  WHERE (
      s.doc_comment LIKE '%@deprecated%'
      AND (' ' || replace(replace(s.doc_comment, char(10), ' '), char(9), ' ') || ' ')
        GLOB '* @deprecated[^A-Za-z0-9_]*'
      OR s.id IN (SELECT symbol_id FROM marked)
    )
    AND s.kind NOT IN ('param', 'type-param')
),
-- One declaration per name in a scope: overloads and merged interfaces are
-- one thing, as deprecated as their tagged part. The bare columns come from
-- the row with the first line.
decls AS MATERIALIZED (
  SELECT
    t.id, t.name, t.kind, t.file_path, MIN(t.line_start) AS line_start,
    t.scope_local_id, t.signature, t.doc_comment, t.is_exported, t.is_default_export
  FROM tagged t
  WHERE NOT t.is_member
  GROUP BY t.file_path, t.name, t.scope_local_id, t.kind
),
-- Every row of a declaration: a use can bind to any of them.
targets AS MATERIALIZED (
  SELECT d.id AS decl_id, a.id AS symbol_id, a.line_start, a.line_end
  FROM decls d
  JOIN symbols a
    ON a.file_path = d.file_path AND a.name = d.name
   AND a.scope_local_id = d.scope_local_id AND a.kind = d.kind
),
-- The files that publish a declaration under a name, barrels included.
published AS MATERIALIZED (
  SELECT d.id AS decl_id, d.file_path, d.name
  FROM decls d
  WHERE d.is_exported
  UNION
  SELECT d.id, c.from_file, c.from_name
  FROM decls d
  JOIN re_export_chains c ON c.to_file = d.file_path AND c.to_name = d.name
),
found AS (
  SELECT t.decl_id, r.file_path, r.line_start, r.column_start, r.kind AS ref_kind
  FROM targets t
  JOIN bindings b ON b.resolved_symbol_id = t.symbol_id
  JOIN "references" r ON r.id = b.reference_id
  UNION
  -- `import * as L from "./lib"; L.old()`: a property name has no binding, so
  -- the member is matched by the namespace import just before it.
  -- CROSS JOIN keeps the walk starting at the few deprecated names.
  SELECT p.decl_id, m.file_path, m.line_start, recv.column_start, recv.kind
  FROM published p
  CROSS JOIN imports i ON i.resolved_path = p.file_path
  CROSS JOIN import_specifiers isp ON isp.import_id = i.id AND isp.kind = 'namespace'
  CROSS JOIN "references" m
    ON m.name = p.name AND m.file_path = isp.file_path AND m.kind = 'member'
  CROSS JOIN "references" recv
    ON recv.file_path = m.file_path AND recv.line_start = m.line_start
   AND recv.name = isp.local_name AND recv.scope_local_id = m.scope_local_id
   AND recv.kind != 'member'
   -- `.` is one column and `?.` two; `wrap(ns).old()` has two as well.
   AND m.column_start - recv.column_end = 1 + m.is_optional_member
  CROSS JOIN bindings rb ON rb.reference_id = recv.id AND rb.resolution_kind = 'imported'
),
-- Imports, exports, closing tags and the declaration's own body are not uses.
uses AS MATERIALIZED (
  SELECT f.decl_id, f.file_path, f.line_start, f.column_start
  FROM found f
  JOIN decls d ON d.id = f.decl_id
  WHERE NOT EXISTS (
      SELECT 1 FROM import_specifiers i
      WHERE i.file_path = f.file_path AND i.line = f.line_start
        AND i.column_start = f.column_start
    )
    -- An export names a thing at its local token, or at the exported one when
    -- it passes on an import.
    AND NOT EXISTS (
      SELECT 1 FROM exports e
      WHERE e.file_path = f.file_path
        AND (
          (e.local_line = f.line_start AND e.local_column = f.column_start)
          OR (e.line_start = f.line_start AND e.column_start = f.column_start)
        )
    )
    AND NOT (
      f.file_path = d.file_path AND EXISTS (
        SELECT 1 FROM targets t
        WHERE t.decl_id = f.decl_id AND f.line_start BETWEEN t.line_start AND t.line_end
      )
    )
    AND NOT (
      f.ref_kind = 'jsx' AND NOT EXISTS (
        SELECT 1 FROM jsx_elements j
        WHERE j.file_path = f.file_path AND j.line_start = f.line_start
          AND j.column_start = f.column_start
      )
    )
  UNION
  SELECT t.decl_id, u.file_path, u.line_start, u.column_start
  FROM targets t
  CROSS JOIN import_only_uses u ON u.symbol_id = t.symbol_id
  WHERE u.is_whole_module = 0
),
counts AS (
  SELECT decl_id, COUNT(*) AS uses, COUNT(DISTINCT file_path) AS files
  FROM uses
  GROUP BY decl_id
),
first_uses AS (
  SELECT decl_id, file_path || ':' || line_start AS first_use
  FROM (
    SELECT *, ROW_NUMBER() OVER (
      PARTITION BY decl_id ORDER BY file_path, line_start, column_start
    ) AS n
    FROM uses
  )
  WHERE n = 1
),
-- A count is complete only when every way to the declaration is followed.
judged AS (
  SELECT
    d.*,
    c.uses AS found_uses,
    c.files AS found_files,
    f.first_use,
    CASE
      WHEN d.file_path IN (SELECT path FROM structure_only_files) THEN 'unfollowed_import'
      -- CROSS JOIN starts at the name and not at all unresolved imports.
      WHEN (d.is_exported OR d.is_default_export) AND EXISTS (
        SELECT 1
        FROM import_specifiers isp
        CROSS JOIN imports i ON i.id = isp.import_id
        WHERE isp.imported_name = d.name AND i.resolved_path IS NULL
          AND i.file_path NOT IN (SELECT path FROM structure_only_files)
      ) THEN 'unfollowed_import'
      WHEN d.is_default_export AND EXISTS (
        SELECT 1
        FROM import_specifiers isp
        CROSS JOIN imports i ON i.id = isp.import_id
        WHERE isp.local_name = d.name AND isp.kind = 'default'
          AND i.resolved_path IS NULL
          AND i.file_path NOT IN (SELECT path FROM structure_only_files)
      ) THEN 'unfollowed_import'
      WHEN c.uses > 0 THEN 'used'
      -- With no use found, a file loaded at run time could hold one.
      WHEN EXISTS (
        SELECT 1 FROM published p
        CROSS JOIN imports i ON i.resolved_path = p.file_path AND i.kind = 'require'
        WHERE p.decl_id = d.id
      ) OR EXISTS (
        SELECT 1 FROM published p
        CROSS JOIN dynamic_imports i ON i.resolved_path = p.file_path
        WHERE p.decl_id = d.id
      ) OR EXISTS (
        SELECT 1 FROM targets t
        CROSS JOIN import_only_uses u ON u.symbol_id = t.symbol_id
        WHERE t.decl_id = d.id AND u.is_whole_module = 1
      ) THEN 'unfollowed_import'
      -- A file with no import and no export declares globals.
      WHEN NOT d.is_exported
        AND NOT EXISTS (SELECT 1 FROM imports i WHERE i.file_path = d.file_path)
        AND NOT EXISTS (SELECT 1 FROM exports e WHERE e.file_path = d.file_path)
        AND EXISTS (
          SELECT 1
          FROM "references" r
          JOIN bindings b ON b.reference_id = r.id
          WHERE r.name = d.name AND r.file_path != d.file_path
            AND b.resolution_kind IN ('global', 'unresolved')
        ) THEN 'global'
      ELSE 'unused'
    END AS reason
  FROM decls d
  LEFT JOIN counts c ON c.decl_id = d.id
  LEFT JOIN first_uses f ON f.decl_id = d.id
),
summary AS (
  SELECT
    name, kind,
    CASE reason WHEN 'unused' THEN 0 WHEN 'global' THEN NULL ELSE found_uses END AS uses,
    CASE reason WHEN 'unused' THEN 0 WHEN 'global' THEN NULL ELSE found_files END AS files,
    reason, file_path, line_start, first_use, signature, doc_comment
  FROM judged
  UNION ALL
  -- Uses of members are not followed yet, so their count is unknown, not zero.
  SELECT
    CASE WHEN parent_name IS NULL THEN name ELSE parent_name || '.' || name END,
    kind, NULL, NULL, 'member', file_path, line_start, NULL, signature, doc_comment
  FROM tagged
  WHERE is_member
  UNION ALL
  SELECT
    symbol_name || '.' || name, 'member', NULL, NULL, 'member', file_path, line_start,
    NULL, CASE WHEN type IS NULL THEN name ELSE name || ': ' || type END, doc_comment
  FROM type_members
  WHERE doc_comment LIKE '%@deprecated%'
    AND (' ' || replace(replace(doc_comment, char(10), ' '), char(9), ' ') || ' ')
      GLOB '* @deprecated[^A-Za-z0-9_]*'
    -- A member of an interface is a symbol too, and listed above.
    AND NOT EXISTS (
      SELECT 1 FROM symbols s
      WHERE s.name = type_members.name AND s.file_path = type_members.file_path
        AND s.line_start = type_members.line_start
        AND s.parent_name = type_members.symbol_name
    )
),
rows AS (
  SELECT
    s.name, s.kind, s.uses, s.files, s.reason,
    s.file_path, s.line_start, NULL AS column_start,
    s.file_path || ':' || s.line_start AS defined_in,
    NULL AS used_in, NULL AS component,
    s.first_use, s.signature, s.doc_comment,
    s.file_path AS decl_path, s.line_start AS decl_line
  FROM summary s, params p
  WHERE p.places = 0
  UNION ALL
  SELECT
    j.name, j.kind, j.found_uses, j.found_files, j.reason,
    u.file_path, u.line_start, u.column_start,
    j.file_path || ':' || j.line_start,
    (
      SELECT CASE WHEN o.kind = 'function' OR o.parent_name IS NULL THEN o.name
                  ELSE o.parent_name || '.' || o.name END
      FROM symbols o
      WHERE o.file_path = u.file_path
        AND u.line_start BETWEEN o.line_start AND o.line_end
        AND o.kind IN ('function', 'method', 'getter', 'setter')
      ORDER BY o.line_end - o.line_start, o.line_start DESC
      LIMIT 1
    ),
    (
      SELECT o.name
      FROM symbols o
      JOIN components c ON c.file_path = o.file_path AND c.name = o.name
      WHERE o.file_path = u.file_path
        AND u.line_start BETWEEN o.line_start AND o.line_end
        AND o.kind IN ('function', 'class', 'const')
      ORDER BY o.line_end - o.line_start, o.line_start DESC
      LIMIT 1
    ),
    j.first_use, j.signature, j.doc_comment,
    j.file_path, j.line_start
  FROM uses u
  JOIN judged j ON j.id = u.decl_id
  JOIN params p ON p.places != 0
)
SELECT
  name, kind, uses, files, reason, file_path, line_start, column_start,
  defined_in, used_in, component, first_use, signature, doc_comment
FROM rows
ORDER BY uses IS NULL, uses DESC, decl_path, decl_line, file_path, line_start, column_start;
