import type { CodemapDatabase } from "../db";
import type { SkippedUseRow } from "./apply-engine";
import type { ResolvedRecipeParamValue } from "./recipe-params";

// Namespace-member uses of the renamed symbol that `rename-preview` knows
// about but deliberately does not edit: a receiver resolving to the same
// namespace import as `namespace_member_rows`, with no other reference
// between receiver and member, whose spelling the edit rows skip (a gap
// other than `.` / proven `?.`, or a receiver more than two columns away).
// Bind values are the recipe's resolved params, in declaration order.
const SKIPPED_RENAME_USES_SQL = `
WITH params(old_name, new_name, kind_filter, in_file, include_tests, include_re_exports, define_in) AS (
  SELECT ?, ?, ?, ?, ?, ?, ?
),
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
skipped AS (
  SELECT DISTINCT m.file_path, m.line_start
  FROM "references" m
  JOIN params p ON m.name = p.old_name
  JOIN "references" recv
    ON recv.file_path = m.file_path
   AND recv.scope_local_id = m.scope_local_id
   AND recv.kind IN ('value', 'type')
   AND (
     recv.line_start < m.line_start
     OR (recv.line_start = m.line_start AND recv.column_end <= m.column_start)
   )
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
    AND NOT EXISTS (
      SELECT 1
      FROM "references" mid
      WHERE mid.file_path = m.file_path
        AND mid.scope_local_id = m.scope_local_id
        AND (
          mid.line_start > recv.line_start
          OR (
            mid.line_start = recv.line_start
            AND mid.column_start >= recv.column_end
          )
        )
        AND (
          mid.line_start < m.line_start
          OR (
            mid.line_start = m.line_start
            AND mid.column_start < m.column_start
          )
        )
    )
    AND NOT (
      recv.line_start = m.line_start
      AND m.column_start - recv.column_end IN (1, 2)
      AND (
        m.column_start - recv.column_end = 1
        OR m.is_optional_member = 1
      )
    )
    AND (p.in_file IS NULL OR m.file_path LIKE p.in_file || '%')
    AND (
      p.include_tests
      OR (m.file_path NOT LIKE '%test.%' AND m.file_path NOT LIKE '%spec.%')
    )
)
SELECT file_path, line_start
FROM skipped
ORDER BY file_path, line_start
`;

/** Known-but-not-renamed namespace-member uses for a `rename-preview` run. */
export function findSkippedRenameUses(
  db: CodemapDatabase,
  values: ResolvedRecipeParamValue[],
): SkippedUseRow[] {
  return db
    .query<SkippedUseRow>(SKIPPED_RENAME_USES_SQL)
    .all(...values)
    .map((row) => ({ file_path: row.file_path, line_start: row.line_start }));
}
