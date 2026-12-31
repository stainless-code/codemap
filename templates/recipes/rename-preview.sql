-- The CROSS JOINs start at the few rows of the renamed symbol. Otherwise SQLite
-- can start at a big table (all bindings, all named imports) and test each row.
WITH RECURSIVE params(old_name, new_name, kind_filter, in_file, include_tests, include_re_exports, define_in, define_line) AS (
  SELECT ?, ?, ?, ?, ?, ?, ?, ?
),
-- matched_symbols intentionally does NOT filter by `in_file`. `in_file` narrows
-- the OUTPUT rows (sites in this file or folder), so when a
-- symbol is defined outside the scope but imported inside it the import rows
-- still surface for review.
matched_symbols AS (
  SELECT s.*
  FROM symbols s, params p
  WHERE s.name = p.old_name
    AND s.name != 'this'
    -- Without their uses, the rename would be half a rename.
    AND s.file_path NOT IN (SELECT path FROM other_language_files)
    AND (p.define_in IS NULL OR s.file_path = p.define_in)
    AND (p.define_line IS NULL OR s.name_line = p.define_line)
    AND (p.kind_filter IS NULL OR s.kind = p.kind_filter)
    AND (
      p.include_tests
      OR (s.file_path NOT LIKE '%test.%' AND s.file_path NOT LIKE '%spec.%')
    )
),
-- `kind` picks a declaration. Others with the same name in the same scope
-- (`const T` + `interface T`, overloads) go with it: one import names them all.
-- Class members are left out: nothing links `new A().run()` to its definition.
target_symbols AS MATERIALIZED (
  SELECT s.*
  FROM symbols s
  JOIN params p ON s.name = p.old_name
  WHERE s.kind NOT IN ('method', 'property', 'getter', 'setter')
    AND (s.file_path, s.scope_local_id) IN (
      SELECT m.file_path, m.scope_local_id
      FROM matched_symbols m
      WHERE m.kind NOT IN ('method', 'property', 'getter', 'setter')
    )
),
-- Files that export the target as `old_name` and will export it as `new_name`.
-- A barrel follows only when it takes `old_name` from such a file: a default
-- export or `export { other as fn }` publishes a name of its own.
published(file_path, hops) AS (
  SELECT e.file_path, 0
  FROM target_symbols s
  CROSS JOIN exports e ON e.file_path = s.file_path AND e.name = s.name
  WHERE s.scope_local_id = 0
    AND e.is_re_export = 0
    AND COALESCE(e.re_export_imported_name, e.name) = s.name
  UNION
  SELECT e.file_path, rec.hops
  FROM published pub
  JOIN exports e
    ON e.is_re_export = 1 AND e.re_export_resolved_path = pub.file_path
  CROSS JOIN params p
  JOIN re_export_chains rec
    ON rec.from_file = e.file_path AND rec.from_name = p.old_name
  WHERE (p.include_re_exports IS NULL OR p.include_re_exports != 0)
    AND rec.to_name = p.old_name
    AND rec.to_file IN (SELECT file_path FROM target_symbols)
    AND (
      e.name = '*'
      OR (e.name = p.old_name AND e.re_export_imported_name = p.old_name)
    )
),
definition_rows AS (
  SELECT
    0 AS priority,
    file_path,
    name_line AS line_start,
    line_end,
    name_column_start AS column_start,
    'definition' AS location_kind,
    0 AS chain_depth,
    '' AS qualifier
  FROM target_symbols
),
-- Import specifiers are addressed at the original named token (the `fn` in
-- `import { fn as g }`), so aliased imports rename the specifier and leave every
-- `g` use alone. `imported_line` / `imported_column` locate that token. A
-- self-aliased specifier (`fn as fn`) carries two tokens both named `fn`; the
-- second branch renames the local token too, so uses renamed to the new name
-- stay bound.
import_rows AS (
  SELECT
    1,
    isp.file_path,
    COALESCE(isp.imported_line, isp.line),
    COALESCE(isp.imported_line, isp.line),
    COALESCE(isp.imported_column, isp.column_start),
    CASE pub.hops WHEN 0 THEN 'import_specifier' ELSE 'barrel_import_specifier' END,
    pub.hops,
    ''
  FROM published pub
  CROSS JOIN imports i ON i.resolved_path = pub.file_path
  CROSS JOIN import_specifiers isp ON isp.import_id = i.id
  JOIN params p ON isp.imported_name = p.old_name
  -- An import that a framework gives has no width, because nobody has written it.
  WHERE isp.kind = 'named' AND isp.column_end > isp.column_start
  UNION ALL
  SELECT
    1,
    isp.file_path,
    isp.line,
    isp.line,
    isp.column_start,
    CASE pub.hops WHEN 0 THEN 'import_specifier' ELSE 'barrel_import_specifier' END,
    pub.hops,
    ''
  FROM published pub
  CROSS JOIN imports i ON i.resolved_path = pub.file_path
  CROSS JOIN import_specifiers isp ON isp.import_id = i.id
  JOIN params p ON isp.imported_name = p.old_name AND isp.local_name = p.old_name
  WHERE isp.kind = 'named' AND isp.column_end > isp.column_start
),
-- `export { fn as g } from "./lib"`: the source-side token, then the exported
-- one when it keeps the name.
re_export_rows AS (
  SELECT
    2, e.file_path, e.local_line, e.local_line, e.local_column, 're_export', pub.hops + 1, ''
  FROM published pub
  JOIN exports e
    ON e.is_re_export = 1 AND e.re_export_resolved_path = pub.file_path
  JOIN params p ON e.re_export_imported_name = p.old_name
  WHERE e.local_line IS NOT NULL
    AND (p.include_re_exports IS NULL OR p.include_re_exports != 0)
  UNION ALL
  SELECT
    2, e.file_path, e.line_start, e.line_end, e.column_start, 're_export', pub.hops + 1, ''
  FROM published pub
  JOIN exports e
    ON e.is_re_export = 1 AND e.re_export_resolved_path = pub.file_path
  JOIN params p ON e.re_export_imported_name = p.old_name AND e.name = p.old_name
  WHERE e.file_path IN (SELECT file_path FROM published)
),
-- Namespace-member usages: `import * as L from "./lib"; L.fn()` and `<L.Fn />`.
-- The member identifier is a `references.kind='member'` row (the bindings engine
-- skips member refs — a property name is not a binding), so the receiver is
-- matched structurally: the reference ending one or two columns before the
-- member, in the same scope, must still resolve to a namespace import, and that
-- import must resolve to a file that publishes the symbol. There is one row per
-- member token, addressed at the receiver with a qualified pattern: a dot for a
-- one-column gap, the optional-chain operator for two. A two-column gap also
-- fits `wrap(L).fn` and `L!.fn`, so that row needs a per-occurrence proof: this
-- member reference's own `is_optional_member = 1`. Line-only proof would lend
-- the row from an unrelated `L.fn()` on the same line, and an optional call
-- (`L.fn?.()`) proves an optional call, not optional member access.
namespace_member_rows AS (
  SELECT
    3,
    m.file_path,
    m.line_start,
    m.line_start,
    recv.column_start,
    CASE
      WHEN recv.kind != 'jsx' THEN 'namespace_member'
      WHEN EXISTS (
        SELECT 1
        FROM jsx_elements j
        WHERE j.file_path = m.file_path
          AND j.line_start = recv.line_start
          AND j.column_start = recv.column_start
      ) THEN 'jsx_element'
      ELSE 'jsx_closing'
    END,
    pub.hops,
    recv.name || CASE m.column_start - recv.column_end WHEN 1 THEN '.' ELSE '?.' END
  FROM published pub
  CROSS JOIN imports i ON i.resolved_path = pub.file_path
  CROSS JOIN import_specifiers isp ON isp.import_id = i.id AND isp.kind = 'namespace'
  CROSS JOIN params p
  JOIN "references" m ON m.name = p.old_name AND m.file_path = isp.file_path
  JOIN "references" recv
    ON recv.file_path = m.file_path
   AND recv.line_start = m.line_start
   AND recv.scope_local_id = m.scope_local_id
   AND recv.kind != 'member'
   AND recv.name = isp.local_name
   AND m.column_start - recv.column_end IN (1, 2)
  -- The receiver must still *be* the namespace import: a local variable that
  -- shadows `L` resolves same-file, and must not drag `L.fn` into the rename.
  JOIN bindings rb
    ON rb.reference_id = recv.id
   AND rb.resolution_kind = 'imported'
  WHERE m.kind = 'member'
    AND (
      m.column_start - recv.column_end = 1
      OR m.is_optional_member = 1
    )
),
-- `import("./lib").Fn` in a type. The name is no binding, but `type_taken` says
-- that one is taken, and it is the first name behind the import. The next import
-- ends the search: `import("./lib")["Fn"]` has no such name.
import_type_rows AS (
  SELECT
    3,
    r.file_path,
    r.line_start,
    r.line_start,
    r.column_start,
    'import_type',
    pub.hops,
    ''
  FROM published pub
  CROSS JOIN dynamic_imports d
    ON d.resolved_path = pub.file_path AND d.source_kind = 'type'
  CROSS JOIN params p
  CROSS JOIN "references" r
    ON r.file_path = d.file_path
   AND r.name = p.old_name
   AND r.scope_local_id = d.scope_local_id
   AND r.unindexed_scope_local_id = r.scope_local_id
   AND r.kind != 'member'
  WHERE (d.type_taken = p.old_name OR substr(d.type_taken, 1, length(p.old_name) + 1) = p.old_name || '.')
    AND (r.line_start, r.column_start) > (d.line_start, d.column_start)
    AND NOT EXISTS (
      SELECT 1
      FROM dynamic_imports other
      WHERE other.file_path = d.file_path
        AND (other.line_start, other.column_start) > (d.line_start, d.column_start)
        AND (other.line_start, other.column_start) < (r.line_start, r.column_start)
    )
    AND NOT EXISTS (
      SELECT 1
      FROM "references" before
      WHERE before.file_path = d.file_path
        AND before.name = r.name
        AND before.kind != 'member'
        AND (before.line_start, before.column_start) > (d.line_start, d.column_start)
        AND (before.line_start, before.column_start) < (r.line_start, r.column_start)
    )
),
-- `r.name = s.name` keeps aliased bindings alone: `import { fn as g }` renames
-- the import specifier (`fn`) and leaves every `g` use byte-identical. A use
-- behind an import follows only when that import is renamed: with
-- `import List from "./List"` the name belongs to the importing file.
reference_rows AS (
  SELECT
    4,
    r.file_path,
    r.line_start,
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
    ''
  FROM target_symbols s
  CROSS JOIN bindings b ON b.resolved_symbol_id = s.id
  CROSS JOIN "references" r ON r.id = b.reference_id AND r.name = s.name
  WHERE b.resolution_kind = 'same-file'
    OR r.file_path IN (
      SELECT isp.file_path
      FROM published pub
      CROSS JOIN imports i ON i.resolved_path = pub.file_path
      CROSS JOIN import_specifiers isp ON isp.import_id = i.id
      CROSS JOIN params p
      WHERE isp.kind = 'named'
        AND isp.imported_name = p.old_name
        AND isp.local_name = p.old_name
    )
  UNION ALL
  -- `export { fn as fn }`: the second name. No binding knows it.
  SELECT 4, e.file_path, e.line_start, e.line_start, e.column_start, 'reference', 0, ''
  FROM published pub
  JOIN exports e ON e.file_path = pub.file_path
  JOIN params p ON e.name = p.old_name
  WHERE pub.hops = 0
    AND e.is_re_export = 0
    AND e.re_export_imported_name IS NULL
    AND (e.local_line, e.local_column) != (e.line_start, e.column_start)
),
-- One row per token: a loop variable is a definition and a reference, a name
-- that a file imports and exports is an import, an export and a reference.
tokens AS (
  SELECT MIN(priority), *
  FROM (
    SELECT * FROM definition_rows
    UNION ALL
    SELECT * FROM import_rows
    UNION ALL
    SELECT * FROM re_export_rows
    UNION ALL
    SELECT * FROM namespace_member_rows
    UNION ALL
    SELECT * FROM import_type_rows
    UNION ALL
    SELECT * FROM reference_rows
  )
  GROUP BY file_path, line_start, column_start
)
SELECT
  t.file_path,
  t.line_start,
  t.line_end,
  t.qualifier || p.old_name AS before_pattern,
  -- `{ size }` is a key and a value. Only the value is renamed.
  CASE
    WHEN EXISTS (
      SELECT 1
      FROM "references" r
      WHERE r.file_path = t.file_path
        AND r.line_start = t.line_start
        AND r.column_start = t.column_start
        AND r.is_shorthand = 1
    ) THEN p.old_name || ': '
    ELSE t.qualifier
  END || p.new_name AS after_pattern,
  t.location_kind,
  t.chain_depth,
  t.column_start
FROM tokens t
CROSS JOIN params p
WHERE (COALESCE(p.in_file, '') = '' OR instr(t.file_path || '/', rtrim(p.in_file, '/') || '/') = 1)
  AND (
    p.include_tests
    OR (t.file_path NOT LIKE '%test.%' AND t.file_path NOT LIKE '%spec.%')
  )
  AND NOT EXISTS (
    SELECT 1 FROM import_only_files f WHERE f.path = t.file_path
  )
ORDER BY t.file_path, t.line_start, t.location_kind, t.column_start;
