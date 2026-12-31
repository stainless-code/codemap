-- SQLite 3.54 takes at most 1,000 tables in a query, after it has put every CTE in
-- each place that names it. So the large ones are named once or twice only.
-- The CROSS JOINs start at the few rows that the question is about. Otherwise
-- SQLite can start at a big table and test each row.
WITH params(symbol, replacement, in_file, require_deprecated, replacement_from) AS (
  SELECT ?, ?, ?, ?, ?
),
-- `Date.now` is a path: it needs no import, so every use can take it. A plain
-- name replaces the import specifier too, and the uses behind that import. With
-- `replacement_from`, every use can take a plain name too: the file gets an
-- import of its own.
wanted AS (
  SELECT
    *,
    instr(replacement, '.') > 0 OR replacement_from != '' AS is_path,
    CASE instr(replacement, '.')
      WHEN 0 THEN replacement
      ELSE substr(replacement, 1, instr(replacement, '.') - 1)
    END AS root
  FROM params
  WHERE length(replacement) > 0 AND replacement != symbol
),
-- Declarations at the top of a file. One import names all declarations with
-- the same name (`const T` + `type T`), so all of them must be deprecated.
targets AS MATERIALIZED (
  SELECT s.id, s.name, s.kind, s.file_path, s.line_start, s.line_end
  FROM symbols s
  JOIN wanted w ON s.name = w.symbol
  WHERE s.scope_local_id = 0
    AND s.file_path NOT IN (SELECT path FROM other_language_files)
    AND s.kind NOT IN ('method', 'property', 'getter', 'setter')
    AND CASE
      WHEN w.require_deprecated = 0 THEN
        s.is_exported = 1 OR s.doc_comment LIKE '%@deprecated%'
      ELSE NOT EXISTS (
        SELECT 1
        FROM symbols o
        WHERE o.file_path = s.file_path
          AND o.name = s.name
          AND o.scope_local_id = 0
          AND o.kind NOT IN ('method', 'property', 'getter', 'setter')
          AND COALESCE(o.doc_comment, '') NOT LIKE '%@deprecated%'
      )
    END
),
-- What a plain replacement is in the files that know it, by the kind of its
-- declarations.
replacement_kinds(file_path, kind) AS (
  SELECT s.file_path, s.kind
  FROM wanted w
  CROSS JOIN symbols s ON s.name = w.replacement
  WHERE s.scope_local_id = 0
  UNION
  -- The files of the symbol and its barrels. No index has only `from_name`.
  SELECT rec.from_file, s.kind
  FROM (
    SELECT file_path FROM targets
    UNION
    SELECT barrel.from_file
    FROM targets t
    CROSS JOIN re_export_chains barrel
      ON barrel.to_file = t.file_path AND barrel.to_name = t.name
  ) known
  CROSS JOIN wanted w
  CROSS JOIN re_export_chains rec
    ON rec.from_file = known.file_path AND rec.from_name = w.replacement
  CROSS JOIN symbols s
    ON s.file_path = rec.to_file
   AND s.name = rec.to_name
   AND s.scope_local_id = 0
  UNION
  SELECT r.file_path, s.kind
  FROM wanted w
  CROSS JOIN targets t
  CROSS JOIN "references" r ON r.file_path = t.file_path AND r.name = w.replacement
  CROSS JOIN bindings b ON b.reference_id = r.id AND b.resolution_kind = 'imported'
  CROSS JOIN symbols s ON s.id = b.resolved_symbol_id
),
-- Files in which a value would get the name of a type, or a type the one of a
-- value.
unfit AS MATERIALIZED (
  SELECT k.file_path
  FROM replacement_kinds k
  CROSS JOIN (
    SELECT
      MAX(kind NOT IN ('interface', 'type')) AS is_value,
      MAX(kind IN ('interface', 'type')) AS is_type
    FROM targets
  ) needed
  -- `codemap_edits` looks at the module of `replacement_from`.
  WHERE (SELECT replacement_from FROM params) = ''
  GROUP BY k.file_path
  HAVING MAX(k.kind NOT IN ('interface', 'type')) < needed.is_value
    OR MAX(k.kind IN ('interface', 'type', 'class', 'enum')) < needed.is_type
),
-- Files to import the symbol from under its own name: its own file and the
-- barrels that lead to it. For a plain name a barrel must export the
-- replacement too, or its importers would lose the import.
published(file_path, hops) AS (
  SELECT found.file_path, found.hops
  FROM (
    SELECT e.file_path, 0 AS hops
    FROM targets t
    JOIN exports e ON e.file_path = t.file_path AND e.name = t.name
    WHERE e.is_re_export = 0
      AND COALESCE(e.re_export_imported_name, e.name) = t.name
    UNION
    SELECT rec.from_file, rec.hops
    FROM targets t
    CROSS JOIN wanted w
    CROSS JOIN re_export_chains rec
      ON rec.to_file = t.file_path AND rec.to_name = t.name AND rec.from_name = t.name
    WHERE w.is_path
      OR EXISTS (
        SELECT 1
        FROM exports x
        WHERE x.file_path = rec.from_file AND x.name = w.replacement
      )
      OR EXISTS (
        SELECT 1
        FROM re_export_chains o
        WHERE o.from_file = rec.from_file AND o.from_name = w.replacement
      )
  ) found
  WHERE found.file_path NOT IN (SELECT file_path FROM unfit)
),
-- What the replacement means in the files that declare or publish the symbol.
replacement_symbols(id) AS (
  SELECT s.id
  FROM targets t
  CROSS JOIN wanted w
  CROSS JOIN symbols s ON s.file_path = t.file_path AND s.name = w.root
  WHERE s.scope_local_id = 0
  UNION
  SELECT b.resolved_symbol_id
  FROM targets t
  CROSS JOIN wanted w
  CROSS JOIN "references" r ON r.file_path = t.file_path AND r.name = w.root
  CROSS JOIN bindings b ON b.reference_id = r.id
  WHERE b.resolution_kind = 'imported'
    AND b.resolved_symbol_id IS NOT NULL
  UNION
  SELECT s.id
  FROM published pub
  CROSS JOIN wanted w
  CROSS JOIN re_export_chains rec
    ON rec.from_file = pub.file_path AND rec.from_name = w.root
  CROSS JOIN symbols s
    ON s.file_path = rec.to_file
   AND s.name = rec.to_name
   AND s.scope_local_id = 0
),
-- Imports of the replacement that are already there.
replacement_imports AS MATERIALIZED (
  SELECT isp.file_path, isp.is_type_only
  FROM import_specifiers isp
  JOIN wanted w ON isp.local_name = w.replacement
  JOIN "references" r
    ON r.file_path = isp.file_path
   AND r.line_start = isp.line
   AND r.column_start = isp.column_start
  JOIN bindings b ON b.reference_id = r.id
  WHERE b.resolved_symbol_id IN (SELECT id FROM replacement_symbols)
),
-- Uses right in a `namespace N { … }`: one may be an `export { now }` in it.
namespace_uses AS (
  SELECT r.id, r.file_path, r.name
  FROM scopes sc
  JOIN "references" r
    ON r.file_path = sc.file_path AND r.scope_local_id = sc.local_id
  WHERE sc.kind = 'namespace' AND r.kind != 'member'
),
-- Bare uses of the replacement would mean something else in these files.
shadowed AS MATERIALIZED (
  SELECT file_path FROM (
  SELECT s.file_path
  FROM symbols s
  JOIN wanted w ON s.name = w.root
  WHERE s.kind NOT IN ('method', 'property', 'getter', 'setter')
    AND (
      s.scope_local_id != 0
      OR w.is_path
      OR s.file_path NOT IN (SELECT file_path FROM targets)
    )
  UNION
  -- An imported `Date` is another one, unless the file of the symbol imports the
  -- same: then that is the one `Date.now` means.
  SELECT isp.file_path
  FROM wanted w
  JOIN import_specifiers isp ON isp.local_name = w.root
  JOIN imports i ON i.id = isp.import_id
  WHERE w.is_path
    AND NOT EXISTS (
      SELECT 1
      FROM import_specifiers known
      JOIN imports k ON k.id = known.import_id
      WHERE known.local_name = w.root
        AND known.file_path IN (SELECT file_path FROM targets)
        AND known.imported_name = isp.imported_name
        AND known.kind = isp.kind
        AND (
          k.resolved_path = i.resolved_path
          OR (k.source = i.source AND i.source NOT LIKE '.%')
        )
    )
  UNION
  SELECT r.file_path
  FROM wanted w
  CROSS JOIN "references" r ON r.name = w.root
  WHERE r.unindexed_scope_local_id IS NOT NULL AND r.kind != 'member'
  UNION
  -- A lowercase JSX tag is an HTML element.
  SELECT r.file_path
  FROM wanted w
  CROSS JOIN "references" r ON r.name = w.symbol
  WHERE r.kind = 'jsx'
    AND w.is_path = 0
    AND substr(w.replacement, 1, 1) GLOB '[a-z]'
  )
  WHERE (SELECT replacement_from FROM params) = ''
),
import_uses AS (
  SELECT
    isp.*,
    pub.hops,
    MIN(isp.is_type_only) OVER (PARTITION BY isp.file_path) AS is_for_types
  FROM published pub
  CROSS JOIN imports i ON i.resolved_path = pub.file_path
  CROSS JOIN import_specifiers isp ON isp.import_id = i.id
  CROSS JOIN wanted w ON isp.imported_name = w.symbol
  WHERE isp.kind = 'named'
),
-- Whether the uses behind an import can take a plain name.
judged_imports AS MATERIALIZED (
  SELECT
    u.*,
    w.symbol,
    w.replacement,
    u.local_name = w.symbol
      AND u.file_path NOT IN (SELECT file_path FROM shadowed)
      AND (
        -- The old import stays.
        u.has_replacement
        OR NOT (
          EXISTS (
            SELECT 1
            FROM "references" r
            WHERE r.file_path = u.file_path
              AND r.name = w.replacement
              AND r.kind != 'member'
          )
          OR EXISTS (
            SELECT 1
            FROM import_specifiers o
            WHERE o.file_path = u.file_path AND o.local_name = w.replacement
          )
          -- `export { now }` of an import: the file would lose that export.
          OR EXISTS (
            SELECT 1
            FROM exports e
            WHERE e.file_path = u.file_path
              AND e.name = w.symbol
              AND e.is_re_export = 1
              AND e.local_line = u.line
              AND e.local_column = u.column_start
          )
          OR EXISTS (
            SELECT 1
            FROM namespace_uses n
            WHERE n.file_path = u.file_path AND n.name = w.symbol
          )
        )
      ) AS is_open
  FROM (
    SELECT
      iu.*,
      -- An `import type` of the replacement serves only a file that imports the
      -- symbol for types too.
      EXISTS (
        SELECT 1
        FROM replacement_imports ri
        WHERE ri.file_path = iu.file_path AND ri.is_type_only <= iu.is_for_types
      ) AS has_replacement
    FROM import_uses iu
  ) u
  CROSS JOIN wanted w
  WHERE w.is_path = 0
),
-- `imported_*` is the `now` in `import { now as n }`. A self-aliased specifier
-- (`now as now`) carries two tokens; `is_local` is the local one.
import_rows AS (
  SELECT DISTINCT
    u.file_path,
    CASE token.is_local WHEN 0 THEN COALESCE(u.imported_line, u.line) ELSE u.line END
      AS line_start,
    CASE token.is_local
      WHEN 0 THEN COALESCE(u.imported_column, u.column_start)
      ELSE u.column_start
    END AS column_start,
    'import_specifier' AS location_kind,
    u.hops AS chain_depth,
    u.symbol AS before_pattern,
    u.replacement AS after_pattern
  FROM judged_imports u
  CROSS JOIN (SELECT 0 AS is_local UNION ALL SELECT 1) token
  WHERE ((u.is_open AND NOT u.has_replacement)
      OR (u.local_name != u.symbol AND NOT token.is_local))
    -- Nobody has written an import that a framework gives.
    AND u.import_id NOT IN (SELECT id FROM imports WHERE kind = 'given')
),
-- `L.now` behind `import * as L`. See `rename-preview.sql` for how the receiver
-- is matched: it must be the import itself, right before the member.
namespace_member_rows AS (
  SELECT
    m.file_path,
    m.line_start,
    recv.column_start,
    'namespace_member',
    pub.hops,
    recv.name || CASE m.column_start - recv.column_end WHEN 1 THEN '.' ELSE '?.' END
      || w.symbol,
    CASE
      WHEN w.is_path THEN ''
      WHEN m.column_start - recv.column_end = 1 THEN recv.name || '.'
      ELSE recv.name || '?.'
    END || w.replacement
  FROM published pub
  CROSS JOIN imports i ON i.resolved_path = pub.file_path
  CROSS JOIN import_specifiers isp ON isp.import_id = i.id AND isp.kind = 'namespace'
  CROSS JOIN wanted w
  JOIN "references" m ON m.name = w.symbol AND m.file_path = isp.file_path
  JOIN "references" recv
    ON recv.file_path = m.file_path
   AND recv.line_start = m.line_start
   AND recv.scope_local_id = m.scope_local_id
   AND recv.kind != 'member'
   AND recv.name = isp.local_name
   AND m.column_start - recv.column_end IN (1, 2)
  JOIN bindings rb ON rb.reference_id = recv.id AND rb.resolution_kind = 'imported'
  WHERE m.kind = 'member'
    AND (m.column_start - recv.column_end = 1 OR m.is_optional_member = 1)
    AND (w.is_path = 0 OR m.file_path NOT IN (SELECT file_path FROM shadowed))
),
use_rows AS (
  SELECT
    r.file_path,
    r.line_start,
    r.column_start,
    CASE
      WHEN EXISTS (
        SELECT 1
        FROM calls c
        WHERE c.file_path = r.file_path
          AND c.line_start = r.line_start
          AND c.column_start = r.column_start
          AND c.callee_name = r.name
          AND c.provenance IS NOT 'creates'
      ) THEN 'call_site'
      ELSE 'reference'
    END,
    0,
    r.name,
    -- `{ now }` is a key and a value. Only the value changes.
    CASE r.is_shorthand WHEN 1 THEN r.name || ': ' ELSE '' END || w.replacement
  FROM targets t
  CROSS JOIN wanted w
  JOIN bindings b ON b.resolved_symbol_id = t.id
  JOIN "references" r ON r.id = b.reference_id
  WHERE r.file_path NOT IN (SELECT file_path FROM shadowed)
    AND r.id NOT IN (SELECT id FROM namespace_uses)
    AND NOT EXISTS (
      SELECT 1
      FROM import_specifiers isp
      WHERE isp.file_path = r.file_path
        AND (
          (isp.line = r.line_start AND isp.column_start = r.column_start)
          OR (isp.imported_line = r.line_start AND isp.imported_column = r.column_start)
        )
    )
    -- Exports keep the old name, and `export { Date.now as x }` is no code.
    AND NOT EXISTS (
      SELECT 1
      FROM exports e
      WHERE e.file_path = r.file_path
        AND (
          (e.line_start = r.line_start AND e.column_start = r.column_start)
          OR (
            r.file_path = t.file_path
            AND e.local_line = r.line_start
            AND e.local_column = r.column_start
          )
          OR (
            w.is_path
            AND e.is_re_export = 1
            AND e.local_line IS NOT NULL
            AND e.line_start = r.line_start
            AND e.column_start > r.column_start
          )
        )
    )
    AND CASE
      WHEN r.file_path = t.file_path THEN
        r.line_start NOT BETWEEN t.line_start AND t.line_end
        -- `clock() { return now(); }` would call itself.
        AND NOT EXISTS (
          SELECT 1
          FROM symbols s
          WHERE s.file_path = r.file_path
            AND s.name = w.root
            AND s.scope_local_id = 0
            AND r.line_start BETWEEN s.line_start AND s.line_end
        )
        AND r.file_path NOT IN (SELECT file_path FROM unfit)
        AND (
          w.is_path
          OR EXISTS (
            SELECT 1
            FROM symbols s
            WHERE s.file_path = r.file_path
              AND s.name = w.replacement
              AND s.scope_local_id = 0
          )
          OR EXISTS (
            SELECT 1
            FROM import_specifiers isp
            WHERE isp.file_path = r.file_path AND isp.local_name = w.replacement
          )
        )
      ELSE
        w.is_path
        OR (
          r.name = w.symbol
          AND r.file_path IN (SELECT file_path FROM judged_imports WHERE is_open)
        )
    END
),
edits AS (
  SELECT * FROM import_rows
  UNION
  SELECT * FROM namespace_member_rows
  UNION
  SELECT * FROM use_rows
)
SELECT
  e.file_path,
  e.line_start,
  e.line_start AS line_end,
  -- Such a row is nothing without the import, and no file has this text.
  CASE p.replacement_from WHEN '' THEN '' ELSE char(0) END || e.before_pattern AS before_pattern,
  e.after_pattern,
  e.location_kind,
  e.chain_depth,
  e.column_start
FROM edits e
CROSS JOIN params p
WHERE (COALESCE(p.in_file, '') = '' OR instr(e.file_path || '/', rtrim(p.in_file, '/') || '/') = 1)
  AND NOT EXISTS (
    SELECT 1 FROM import_only_files f WHERE f.path = e.file_path
  )
ORDER BY e.file_path, e.line_start, e.location_kind, e.column_start;
