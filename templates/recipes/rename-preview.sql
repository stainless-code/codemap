WITH params(old_name, new_name, kind_filter, in_file, include_tests, include_re_exports, define_in) AS (
  SELECT ?, ?, ?, ?, ?, ?, ?
),
-- target_symbols intentionally does NOT filter by `in_file`. `in_file` narrows
-- the OUTPUT rows (definition / import call sites whose own `file_path` is
-- under the prefix), so when a symbol is defined outside the scope but
-- imported inside it the import rows still surface for review.
target_symbols AS (
  SELECT s.*
  FROM symbols s, params p
  WHERE s.name = p.old_name
    AND (p.define_in IS NULL OR s.file_path = p.define_in)
    AND (p.kind_filter IS NULL OR s.kind = p.kind_filter)
    AND (
      p.include_tests
      OR (s.file_path NOT LIKE '%test.%' AND s.file_path NOT LIKE '%spec.%')
    )
),
definition_rows AS (
  SELECT
    s.file_path,
    s.line_start,
    s.line_end,
    p.old_name AS before_pattern,
    p.new_name AS after_pattern,
    'definition' AS location_kind,
    0 AS chain_depth,
    s.name_column_start AS column_start
  FROM target_symbols s, params p
  WHERE p.in_file IS NULL OR s.file_path LIKE p.in_file || '%'
),
import_rows AS (
  -- Per-binding import specifier rows. `import_specifiers.line` is the
  -- specifier token's own line, so multi-line import statements rename on the
  -- right line; `imported_column` is the original named token (the `fn` in
  -- `import { fn as g }`), so aliased imports rename the specifier and leave
  -- every `g` use alone.
  SELECT DISTINCT
    isp.file_path,
    isp.line AS line_start,
    isp.line AS line_end,
    p.old_name AS before_pattern,
    p.new_name AS after_pattern,
    'import_specifier' AS location_kind,
    0 AS chain_depth,
    COALESCE(isp.imported_column, isp.column_start) AS column_start
  FROM import_specifiers isp
  JOIN imports i ON i.id = isp.import_id
  JOIN target_symbols s
    ON i.resolved_path = s.file_path AND isp.imported_name = s.name
  CROSS JOIN params p
  WHERE isp.kind = 'named'
    AND isp.imported_name = p.old_name
    AND (p.in_file IS NULL OR isp.file_path LIKE p.in_file || '%')
    AND (
      p.include_tests
      OR (isp.file_path NOT LIKE '%test.%' AND isp.file_path NOT LIKE '%spec.%')
    )
),
call_rows AS (
  SELECT DISTINCT
    c.file_path,
    c.line_start,
    c.line_start AS line_end,
    p.old_name AS before_pattern,
    p.new_name AS after_pattern,
    'call_site' AS location_kind,
    0 AS chain_depth,
    c.column_start AS column_start
  FROM calls c
  CROSS JOIN params p
  WHERE c.callee_name = p.old_name
    AND (c.provenance IS NULL OR c.provenance = 'ast')
    AND (p.in_file IS NULL OR c.file_path LIKE p.in_file || '%')
    AND (
      p.include_tests
      OR (c.file_path NOT LIKE '%test.%' AND c.file_path NOT LIKE '%spec.%')
    )
    AND (
      p.define_in IS NULL
      OR EXISTS (
        SELECT 1
        FROM "references" r
        JOIN bindings b ON b.reference_id = r.id
        WHERE r.file_path = c.file_path
          AND r.line_start = c.line_start
          AND r.name = p.old_name
          AND b.resolved_symbol_id IN (SELECT id FROM target_symbols)
      )
    )
),
re_export_rows AS (
  SELECT DISTINCT
    e.file_path,
    e.line_start,
    e.line_end,
    p.old_name AS before_pattern,
    p.new_name AS after_pattern,
    're_export' AS location_kind,
    rec.hops AS chain_depth,
    NULL AS column_start
  FROM exports e
  JOIN re_export_chains rec
    ON rec.from_file = e.file_path AND rec.from_name = e.name
  JOIN target_symbols s
    ON rec.to_file = s.file_path AND rec.to_name = s.name
  CROSS JOIN params p
  WHERE (p.include_re_exports IS NULL OR p.include_re_exports != 0)
    AND (p.in_file IS NULL OR e.file_path LIKE p.in_file || '%')
    AND (
      p.include_tests
      OR (e.file_path NOT LIKE '%test.%' AND e.file_path NOT LIKE '%spec.%')
    )
),
-- Namespace-member usages: `import * as L from "./lib"; L.fn()`.
-- The member identifier is a `references.kind='member'` row (the bindings engine
-- skips member refs — a property name is not a binding), so the receiver is
-- matched structurally: the value/type reference ending immediately before the
-- member's dot, in the same scope, must still resolve to a namespace import, and
-- that import must resolve to the symbol's own file or re-export it through a
-- barrel. The pattern is qualified (`L.fn` → `L.newName`) so a homonym reached
-- through a different receiver on the same line keeps its name.
namespace_member_rows AS (
  SELECT
    m.file_path,
    m.line_start,
    m.line_start AS line_end,
    recv.name || '.' || p.old_name AS before_pattern,
    recv.name || '.' || p.new_name AS after_pattern,
    'namespace_member' AS location_kind,
    COALESCE(MIN(rec.hops), 0) AS chain_depth,
    recv.column_start AS column_start
  FROM "references" m
  JOIN params p ON m.name = p.old_name
  JOIN "references" recv
    ON recv.file_path = m.file_path
   AND recv.line_start = m.line_start
   AND recv.scope_local_id = m.scope_local_id
   AND recv.kind IN ('value', 'type')
   AND recv.column_end = m.column_start - 1
  -- The receiver must still *be* the namespace import: a local variable that
  -- shadows `L` resolves same-file, and must not drag `L.fn` into the rename.
  JOIN bindings rb
    ON rb.reference_id = recv.id
   AND rb.resolution_kind = 'imported'
  JOIN import_specifiers isp
    ON isp.file_path = m.file_path
   AND isp.kind = 'namespace'
   AND isp.local_name = recv.name
  JOIN imports i ON i.id = isp.import_id
  JOIN target_symbols s ON s.name = m.name
  LEFT JOIN re_export_chains rec
    ON rec.from_file = i.resolved_path
   AND rec.from_name = m.name
   AND rec.to_file = s.file_path
   AND rec.to_name = s.name
  WHERE m.kind = 'member'
    AND i.resolved_path IS NOT NULL
    AND (
      i.resolved_path = s.file_path
      OR (
        rec.to_file IS NOT NULL
        AND (p.include_re_exports IS NULL OR p.include_re_exports != 0)
      )
    )
    AND (p.in_file IS NULL OR m.file_path LIKE p.in_file || '%')
    AND (
      p.include_tests
      OR (m.file_path NOT LIKE '%test.%' AND m.file_path NOT LIKE '%spec.%')
    )
  GROUP BY m.file_path, m.line_start, recv.name, p.old_name, p.new_name
),
-- Imports that resolve to a barrel re-exporting the target (consumer names the
-- symbol in specifiers but resolved_path is the barrel file, not the defining module).
barrel_import_rows AS (
  SELECT DISTINCT
    i.file_path,
    i.line_number AS line_start,
    i.line_number AS line_end,
    p.old_name AS before_pattern,
    p.new_name AS after_pattern,
    'barrel_import_specifier' AS location_kind,
    rec.hops AS chain_depth,
    NULL AS column_start
  FROM imports i
  JOIN json_each(i.specifiers) spec
  JOIN re_export_chains rec
    ON rec.from_file = i.resolved_path AND rec.from_name = spec.value
  JOIN target_symbols s
    ON rec.to_file = s.file_path AND rec.to_name = s.name
  CROSS JOIN params p
  WHERE spec.value = p.old_name
    AND (p.include_re_exports IS NULL OR p.include_re_exports != 0)
    AND i.resolved_path IS NOT NULL
    AND i.resolved_path != s.file_path
    AND (p.in_file IS NULL OR i.file_path LIKE p.in_file || '%')
    AND (
      p.include_tests
      OR (i.file_path NOT LIKE '%test.%' AND i.file_path NOT LIKE '%spec.%')
    )
),
-- Binding-resolved identifier sites not already covered by definition / call CTEs.
-- `r.name = p.old_name` keeps aliased bindings alone: `import { fn as g }` renames
-- the import specifier (`fn`) and leaves every `g` use byte-identical. Without
-- the filter the alias use emits a `before_pattern` the line does not contain,
-- which would abort the whole rename with `line content drifted`.
reference_rows AS (
  SELECT DISTINCT
    r.file_path,
    r.line_start,
    r.line_start AS line_end,
    p.old_name AS before_pattern,
    p.new_name AS after_pattern,
    'reference' AS location_kind,
    0 AS chain_depth,
    r.column_start AS column_start
  FROM bindings b
  JOIN "references" r ON r.id = b.reference_id
  JOIN target_symbols s ON s.id = b.resolved_symbol_id
  CROSS JOIN params p
  WHERE (p.in_file IS NULL OR r.file_path LIKE p.in_file || '%')
    AND r.name = p.old_name
    AND (
      p.include_tests
      OR (r.file_path NOT LIKE '%test.%' AND r.file_path NOT LIKE '%spec.%')
    )
    AND NOT EXISTS (
      SELECT 1
      FROM target_symbols s2
      WHERE s2.id = s.id
        AND s2.file_path = r.file_path
        AND r.line_start BETWEEN s2.line_start AND s2.line_end
    )
    -- Only the reference that sits under the callee token is redundant; a
    -- second occurrence of the name on the same line (nested call
    -- `fn(fn(x))`) keeps its own row.
    AND NOT EXISTS (
      SELECT 1
      FROM calls c
      WHERE c.file_path = r.file_path
        AND c.line_start = r.line_start
        AND c.callee_name = p.old_name
        AND c.column_start = r.column_start
        AND (c.provenance IS NULL OR c.provenance = 'ast')
    )
    -- Import specifiers are their own row kind (`import_rows`) — never also a
    -- binding reference. `import_specifiers.line` is the specifier token's
    -- line, so this also covers multi-line import statements.
    AND NOT EXISTS (
      SELECT 1
      FROM import_specifiers isp2
      WHERE isp2.file_path = r.file_path
        AND isp2.line = r.line_start
        AND isp2.imported_name = p.old_name
    )
),
-- jsx_elements covers member/namespaced tags where references suppress JSXMemberExpression.
jsx_element_rows AS (
  SELECT DISTINCT
    j.file_path,
    j.line_start,
    j.line_start AS line_end,
    CASE
      WHEN j.namespace_prefix IS NOT NULL AND j.namespace_prefix != '' THEN
        j.namespace_prefix || '.' || p.old_name
      ELSE
        p.old_name
    END AS before_pattern,
    CASE
      WHEN j.namespace_prefix IS NOT NULL AND j.namespace_prefix != '' THEN
        j.namespace_prefix || '.' || p.new_name
      ELSE
        p.new_name
    END AS after_pattern,
    'jsx_element' AS location_kind,
    0 AS chain_depth,
    NULL AS column_start
  FROM jsx_elements j
  CROSS JOIN params p
  WHERE j.component_name = p.old_name
    AND j.is_fragment = 0
    AND j.is_lowercase = 0
    AND (p.in_file IS NULL OR j.file_path LIKE p.in_file || '%')
    AND (
      p.include_tests
      OR (j.file_path NOT LIKE '%test.%' AND j.file_path NOT LIKE '%spec.%')
    )
    AND (
      p.define_in IS NULL
      OR EXISTS (
        SELECT 1
        FROM bindings b
        JOIN "references" r ON r.id = b.reference_id
        JOIN target_symbols s ON s.id = b.resolved_symbol_id
        WHERE r.file_path = j.file_path
          AND r.line_start = j.line_start
          AND r.kind = 'jsx'
      )
    )
    AND NOT EXISTS (
      SELECT 1
      FROM bindings b
      JOIN "references" r ON r.id = b.reference_id
      JOIN target_symbols s ON s.id = b.resolved_symbol_id
      WHERE r.file_path = j.file_path
        AND r.line_start = j.line_start
        AND r.name = p.old_name
        AND r.kind = 'jsx'
    )
),
jsx_closing_rows AS (
  SELECT DISTINCT
    j.file_path,
    j.line_end AS line_start,
    j.line_end AS line_end,
    '</' || CASE
      WHEN j.namespace_prefix IS NOT NULL AND j.namespace_prefix != '' THEN
        j.namespace_prefix || '.' || p.old_name
      ELSE
        p.old_name
    END AS before_pattern,
    '</' || CASE
      WHEN j.namespace_prefix IS NOT NULL AND j.namespace_prefix != '' THEN
        j.namespace_prefix || '.' || p.new_name
      ELSE
        p.new_name
    END AS after_pattern,
    'jsx_closing' AS location_kind,
    0 AS chain_depth,
    NULL AS column_start
  FROM jsx_elements j
  CROSS JOIN params p
  WHERE j.component_name = p.old_name
    AND j.is_fragment = 0
    AND j.is_lowercase = 0
    AND j.is_self_closing = 0
    AND j.line_end > j.line_start
    AND (p.in_file IS NULL OR j.file_path LIKE p.in_file || '%')
    AND (
      p.include_tests
      OR (j.file_path NOT LIKE '%test.%' AND j.file_path NOT LIKE '%spec.%')
    )
    AND (
      p.define_in IS NULL
      OR EXISTS (
        SELECT 1
        FROM bindings b
        JOIN "references" r ON r.id = b.reference_id
        JOIN target_symbols s ON s.id = b.resolved_symbol_id
        WHERE r.file_path = j.file_path
          AND r.line_start = j.line_end
          AND r.kind = 'jsx'
      )
    )
    AND NOT EXISTS (
      SELECT 1
      FROM bindings b
      JOIN "references" r ON r.id = b.reference_id
      JOIN target_symbols s ON s.id = b.resolved_symbol_id
      WHERE r.file_path = j.file_path
        AND r.line_start = j.line_end
        AND r.name = p.old_name
        AND r.kind = 'jsx'
    )
)
SELECT *
FROM definition_rows
UNION ALL
SELECT *
FROM import_rows
UNION ALL
SELECT *
FROM call_rows
UNION ALL
SELECT *
FROM re_export_rows
UNION ALL
SELECT *
FROM barrel_import_rows
UNION ALL
SELECT *
FROM namespace_member_rows
UNION ALL
SELECT *
FROM reference_rows
UNION ALL
SELECT *
FROM jsx_element_rows
UNION ALL
SELECT *
FROM jsx_closing_rows
ORDER BY file_path, line_start, location_kind;
