import type { CodemapDatabase } from "../db";
import { placeOf } from "./impact-notes";

const isStaticSql = (symbol: string): string =>
  `(${["", "private ", "protected "]
    .map((access) => `${symbol}.signature GLOB '${access}static *'`)
    .join(" OR ")})`;

const RELATED_TYPES_SQL = `
  owners(id) AS (
    SELECT own.id FROM targets t
    CROSS JOIN symbols own ON own.name = t.parent_name AND own.file_path = t.file_path
      AND own.class_scope_id = t.class_scope_id AND own.kind IN ('class', 'interface')
  ),
  above(id) AS (
    SELECT id FROM owners
    UNION
    SELECT h.base_symbol_id FROM above
    CROSS JOIN symbols child ON child.id = above.id
    CROSS JOIN type_heritage h ON h.child_file_path = child.file_path
      AND h.child_class_scope_id = child.class_scope_id
    WHERE h.base_symbol_id IS NOT NULL
  ),
  below(id) AS (
    SELECT id FROM owners
    UNION
    SELECT child.id FROM below
    CROSS JOIN type_heritage h ON h.base_symbol_id = below.id
    CROSS JOIN symbols child ON child.name = h.child_name
      AND child.file_path = h.child_file_path AND child.class_scope_id = h.child_class_scope_id
  ),
  related(id) AS MATERIALIZED (SELECT id FROM above UNION SELECT id FROM below)`;

const WRITTEN_TYPE_SQL = `CASE
    WHEN json_type(object.value_type) = 'text' THEN object.value_type ->> '$'
    WHEN json_array_length(object.value_type) = 2 AND object.value_type ->> 1 = 'new'
    THEN object.value_type ->> 0
  END`;

const USES_SQL = `
  WITH RECURSIVE
  targets AS MATERIALIZED (
    SELECT s.* FROM json_each(?) target CROSS JOIN symbols s ON s.id = target.value
  ),
  ${RELATED_TYPES_SQL},
  near(file_path) AS MATERIALIZED (
    SELECT file_path FROM targets
    UNION
    SELECT o.file_path FROM targets t CROSS JOIN "references" o ON o.name = t.parent_name
  ),
  named(id, file_path, line_start, column_start, is_bound) AS (
    SELECT r.id, r.file_path, r.line_start, r.column_start, 0
    FROM (SELECT DISTINCT name FROM targets) wanted
    CROSS JOIN "references" r ON r.name = wanted.name
    WHERE r.kind = 'member' OR r.is_shorthand = 1
    UNION ALL
    -- A constructor parameter that is a property too.
    SELECT r.id, r.file_path, r.line_start, r.column_start, 1
    FROM targets t
    CROSS JOIN bindings b ON b.resolved_symbol_id = t.id
    CROSS JOIN "references" r ON r.id = b.reference_id
    UNION ALL
    SELECT NULL, s.file_path, s.name_line, s.name_column_start, 0
    FROM (SELECT DISTINCT name FROM targets) wanted
    CROSS JOIN symbols s ON s.name = wanted.name
    WHERE s.kind = 'method' AND s.class_scope_id IS NULL
    UNION ALL
    SELECT NULL, e.file_path, a.line, a.column_start, 0
    FROM (SELECT DISTINCT t.name FROM targets t
          CROSS JOIN owners CROSS JOIN symbols own ON own.id = owners.id
            AND own.kind = 'interface') wanted
    CROSS JOIN jsx_attributes a ON a.name = wanted.name
    CROSS JOIN jsx_elements e ON e.id = a.element_id
  ),
  used AS MATERIALIZED (
    SELECT * FROM named
    ORDER BY is_bound DESC, file_path IN (SELECT file_path FROM near) DESC, file_path, line_start
    LIMIT ?
  ),
  objects(reference_id, id) AS MATERIALIZED (
    SELECT r.id, b.resolved_symbol_id
    FROM used
    CROSS JOIN "references" r ON r.id = used.id
    CROSS JOIN "references" o ON o.file_path = r.file_path AND o.line_start = r.line_start
      AND o.kind = 'value'
      AND (r.kind = 'member' AND o.column_end + 1 + r.is_optional_member = r.column_start
        OR (r.kind = 'member' OR r.is_write = 1) AND o.column_start > r.column_end
          AND EXISTS (SELECT 1 FROM json_each(o.taken_members) WHERE value = r.name))
    CROSS JOIN bindings b ON b.reference_id = o.id
  ),
  types(object_id, type_id, is_static) AS MATERIALIZED (
    SELECT object.id, object.id, 1
    FROM (SELECT DISTINCT id FROM objects) used_object
    CROSS JOIN symbols object ON object.id = used_object.id
    WHERE object.kind IN ('class', 'enum')
    UNION
    SELECT object.id, b.resolved_symbol_id, 0
    FROM (SELECT DISTINCT id FROM objects) used_object
    CROSS JOIN symbols object ON object.id = used_object.id
    CROSS JOIN "references" r ON r.name = ${WRITTEN_TYPE_SQL} AND r.file_path = object.file_path
      AND r.line_start BETWEEN object.line_start AND object.line_end
    CROSS JOIN bindings b ON b.reference_id = r.id
    WHERE object.value_type IS NOT NULL
  ),
  meanings(object_id, meaning) AS MATERIALIZED (
    SELECT types.object_id, CASE
        WHEN member.id IN (SELECT id FROM targets) THEN 'target'
        WHEN types.is_static AND NOT EXISTS (SELECT 1 FROM targets t WHERE ${isStaticSql("t")})
        THEN 'other'
        WHEN member.id IS NOT NULL AND type.id NOT IN (SELECT id FROM related)
        THEN 'other'
      END
    FROM types
    CROSS JOIN symbols type ON type.id = types.type_id
    LEFT JOIN symbols member ON member.name IN (SELECT name FROM targets)
      AND member.file_path = type.file_path AND member.parent_name = type.name
      AND member.class_scope_id = type.class_scope_id
      AND ${isStaticSql("member")} = types.is_static
  )
  SELECT used.file_path, used.line_start, used.column_start, CASE
      WHEN used.is_bound OR callee.id IN (SELECT id FROM targets) THEN 'target'
      WHEN callee.id IS NULL THEN meanings.meaning
      WHEN NOT EXISTS (
        SELECT 1 FROM related CROSS JOIN symbols own ON own.id = related.id
        WHERE own.file_path = callee.file_path AND own.class_scope_id = callee.class_scope_id)
      THEN 'other'
    END AS meaning
  FROM used
  LEFT JOIN objects ON objects.reference_id = used.id
  LEFT JOIN meanings ON meanings.object_id = objects.id
  LEFT JOIN calls c ON c.file_path = used.file_path AND c.line_start = used.line_start
    AND c.column_start = used.column_start AND c.provenance = 'ast'
  LEFT JOIN symbols callee ON callee.id = c.callee_symbol_id`;

interface FoundUse {
  file_path: string;
  line_start: number;
  column_start: number;
  meaning: "target" | "other" | null;
}

export interface PropertyUse extends Omit<FoundUse, "meaning"> {
  by_name: boolean;
}

export interface PropertyUses {
  uses: PropertyUse[];
  linesOfOtherTypes: number;
  isCut: boolean;
}

export function findPropertyUses(
  db: CodemapDatabase,
  targetIds: Iterable<number>,
  limit: number,
  linesOfCallers: ReadonlySet<string>,
): PropertyUses {
  const found = db
    .query<FoundUse>(USES_SQL)
    .all(JSON.stringify([...targetIds]), limit + 1);
  const isCut = found.length > limit;
  const lines = Map.groupBy(found.slice(0, limit), placeOf);
  const uses: PropertyUse[] = [];
  let linesOfOtherTypes = 0;
  for (const [place, inLine] of lines) {
    if (linesOfCallers.has(place)) continue;
    const use =
      inLine.find(({ meaning }) => meaning === "target") ??
      inLine.find(({ meaning }) => meaning === null);
    if (use === undefined) {
      linesOfOtherTypes += 1;
      continue;
    }
    const { meaning, ...where } = use;
    uses.push({ ...where, by_name: meaning === null });
  }
  return { uses, linesOfOtherTypes, isCut };
}
