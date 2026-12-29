import type { CodemapDatabase } from "../db";
import { placeOf } from "./impact-notes";

const USES_READ_AT_ONCE = 1000;

const RELATED_TYPES_SQL = `
  WITH RECURSIVE owners(id) AS (
    SELECT own.id
    FROM json_each(?) target
    CROSS JOIN symbols t ON t.id = target.value
    CROSS JOIN symbols own ON own.name = t.parent_name AND own.file_path = t.file_path
      AND own.class_scope_id = t.class_scope_id AND own.kind IN ('class', 'interface')
  ),
  heirs(id) AS (
    SELECT id FROM owners
    UNION
    SELECT child.id FROM heirs
    CROSS JOIN type_heritage h ON h.base_symbol_id = heirs.id
    CROSS JOIN symbols child ON child.name = h.child_name
      AND child.file_path = h.child_file_path AND child.class_scope_id = h.child_class_scope_id
  ),
  related(id) AS (
    SELECT id FROM heirs
    UNION
    SELECT h.base_symbol_id FROM related
    CROSS JOIN symbols child ON child.id = related.id
    CROSS JOIN type_heritage h ON h.child_file_path = child.file_path
      AND h.child_class_scope_id = child.class_scope_id
    WHERE h.base_symbol_id IS NOT NULL
  )
  SELECT s.id, s.kind, s.id IN (SELECT id FROM owners) AS is_owner
  FROM related CROSS JOIN symbols s ON s.id = related.id`;

const USES_OF_NAME_SQL = `
  WITH
  targets AS MATERIALIZED (
    SELECT s.* FROM json_each(?) target CROSS JOIN symbols s ON s.id = target.value
  ),
  wanted(name) AS MATERIALIZED (SELECT DISTINCT name FROM targets),
  files_naming_the_owner(file_path) AS MATERIALIZED (
    SELECT file_path FROM targets
    UNION
    SELECT o.file_path FROM targets t CROSS JOIN "references" o ON o.name = t.parent_name
  ),
  uses_of_constructor_parameter AS (
    SELECT r.id, r.file_path, r.line_start, r.column_start, 1 AS is_bound
    FROM targets t
    CROSS JOIN bindings b ON b.resolved_symbol_id = t.id
    CROSS JOIN "references" r ON r.id = b.reference_id
    WHERE (r.line_start, r.column_start) != (t.name_line, t.name_column_start)
  ),
  uses_of_name AS (
    SELECT r.id, r.file_path, r.line_start, r.column_start, 0 AS is_bound
    FROM wanted CROSS JOIN "references" r ON r.name = wanted.name
    WHERE r.kind = 'member' OR r.is_shorthand = 1
  ),
  functions_in_objects AS (
    SELECT NULL, s.file_path, s.name_line, s.name_column_start, 0
    FROM wanted CROSS JOIN symbols s ON s.name = wanted.name
    WHERE s.kind IN ('method', 'getter', 'setter') AND s.class_scope_id IS NULL
      AND s.id NOT IN (SELECT id FROM targets)
  ),
  jsx_attributes_of_name AS (
    SELECT NULL, e.file_path, a.line, a.column_start, 0
    FROM wanted
    CROSS JOIN jsx_attributes a ON a.name = wanted.name
    CROSS JOIN jsx_elements e ON e.id = a.element_id
    WHERE ?
  )
  SELECT * FROM (
    SELECT * FROM uses_of_constructor_parameter
    UNION ALL SELECT * FROM uses_of_name
    UNION ALL SELECT * FROM functions_in_objects
    UNION ALL SELECT * FROM jsx_attributes_of_name
  )
  ORDER BY is_bound DESC,
    file_path IN (SELECT file_path FROM files_naming_the_owner) DESC,
    file_path, line_start, column_start
  LIMIT ${USES_READ_AT_ONCE} OFFSET ?`;

const IS_STATIC_SQL = `(${["", "private ", "protected "]
  .map((access) => `member.signature GLOB '${access}static *'`)
  .join(" OR ")})`;

const IS_PRIVATE_SQL =
  "member.name_column_end - member.name_column_start = length(member.name) + 1";

const IS_WRITTEN_AGAIN_SQL = `EXISTS (
    SELECT 1 FROM bindings b
    CROSS JOIN "references" w ON w.id = b.reference_id AND w.is_write = 1
    WHERE b.resolved_symbol_id = object.id
      AND (w.line_start, w.column_start) != (object.name_line, object.name_column_start))`;

const TYPE_NAME_SQL = `CASE
    WHEN object.kind NOT IN ('const', 'let', 'var', 'param') THEN NULL
    WHEN json_type(object.value_type) = 'text' THEN object.value_type ->> '$'
    WHEN json_array_length(object.value_type) = 2 AND object.value_type ->> 1 = 'new'
      AND NOT ${IS_WRITTEN_AGAIN_SQL}
    THEN object.value_type ->> 0
  END`;

const KNOWN_OBJECTS_SQL = `
  WITH
  used AS MATERIALIZED (
    SELECT r.* FROM json_each(?) wanted CROSS JOIN "references" r ON r.id = wanted.value
  ),
  objects(use_id, name, id) AS MATERIALIZED (
    SELECT used.id, used.name, b.resolved_symbol_id
    FROM used
    CROSS JOIN "references" o ON o.file_path = used.file_path AND o.line_start = used.line_start
      AND o.kind = 'value'
      AND (used.kind = 'member' AND o.column_end + 1 + used.is_optional_member = used.column_start
        OR (used.kind = 'member' OR used.is_write = 1) AND o.column_start > used.column_end
          AND EXISTS (SELECT 1 FROM json_each(o.taken_members) WHERE value = used.name))
    CROSS JOIN bindings b ON b.reference_id = o.id
  ),
  types(use_id, name, id, is_class_itself) AS (
    SELECT objects.use_id, objects.name, object.id, 1
    FROM objects CROSS JOIN symbols object ON object.id = objects.id AND object.kind = 'class'
    UNION
    SELECT objects.use_id, objects.name, b.resolved_symbol_id, 0
    FROM objects
    CROSS JOIN symbols object ON object.id = objects.id
    CROSS JOIN "references" r ON r.name = ${TYPE_NAME_SQL}
      AND r.file_path = object.file_path
      AND r.line_start BETWEEN object.line_start AND object.line_end
    CROSS JOIN bindings b ON b.reference_id = r.id
  )
  SELECT types.use_id, type.id AS type_id, type.kind AS type_kind, member.id AS member_id,
         types.is_class_itself
  FROM types
  CROSS JOIN symbols type ON type.id = types.id
  LEFT JOIN symbols member ON member.name = types.name AND member.file_path = type.file_path
    AND member.kind IN ('property', 'getter', 'setter', 'method', 'param')
    AND member.parent_name = type.name AND member.class_scope_id = type.class_scope_id
    AND ${IS_STATIC_SQL} = types.is_class_itself AND NOT ${IS_PRIVATE_SQL}
  UNION
  SELECT used.id, own.id, own.kind, member.id, 0
  FROM used
  CROSS JOIN calls c ON c.file_path = used.file_path AND c.line_start = used.line_start
    AND c.column_start = used.column_start AND c.provenance = 'ast'
  CROSS JOIN symbols member ON member.id = c.callee_symbol_id
  LEFT JOIN symbols own ON own.file_path = member.file_path AND own.name = member.parent_name
    AND own.class_scope_id = member.class_scope_id AND own.kind IN ('class', 'interface')`;

interface FoundUse {
  id: number | null;
  file_path: string;
  line_start: number;
  column_start: number;
  is_bound: number;
}

interface KnownObject {
  use_id: number;
  type_id: number | null;
  type_kind: string | null;
  member_id: number | null;
  is_class_itself: number;
}

const FROM_STRONGEST = ["sure", "by_name", "of_another_class"] as const;

type Certainty = (typeof FROM_STRONGEST)[number];

export interface PropertyUse extends Pick<
  FoundUse,
  "file_path" | "line_start" | "column_start"
> {
  by_name: boolean;
}

export interface PropertyUses {
  uses: PropertyUse[];
  linesOfOtherClasses: number;
  isCut: boolean;
}

export function findPropertyUses(
  db: CodemapDatabase,
  targetIds: ReadonlySet<number>,
  limit: number,
  linesOfCallers: ReadonlySet<string>,
): PropertyUses {
  const targets = JSON.stringify([...targetIds]);
  const types = db
    .query<{ id: number; kind: string; is_owner: number }>(RELATED_TYPES_SQL)
    .all(targets);
  const related = new Set(types.map(({ id }) => id));
  const owners = types.filter(({ is_owner }) => is_owner === 1);
  const isOfInterface = owners.some(({ kind }) => kind === "interface");
  const isOfClass = owners.length > 0 && !isOfInterface;
  const certaintyOf = (objects: readonly KnownObject[] = []): Certainty => {
    if (objects.some(({ member_id }) => targetIds.has(member_id ?? -1))) {
      return "sure";
    }
    const isOfAnotherClass =
      isOfClass &&
      objects.length > 0 &&
      objects.every(
        ({ type_id, type_kind, member_id, is_class_itself }) =>
          type_id !== null &&
          type_kind === "class" &&
          !related.has(type_id) &&
          (member_id !== null || is_class_itself === 1),
      );
    return isOfAnotherClass ? "of_another_class" : "by_name";
  };

  const readUses = db.query<FoundUse>(USES_OF_NAME_SQL);
  const readObjects = db.query<KnownObject>(KNOWN_OBJECTS_SQL);
  const lines = new Map<string, { use: FoundUse; certainty: Certainty }>();
  for (let offset = 0; ; offset += USES_READ_AT_ONCE) {
    const found = readUses.all(targets, Number(isOfInterface), offset);
    const objects = Map.groupBy(
      readObjects.all(JSON.stringify(found.flatMap(({ id }) => id ?? []))),
      ({ use_id }) => use_id,
    );
    for (const use of found) {
      const place = placeOf(use);
      if (linesOfCallers.has(place)) continue;
      const certainty =
        use.is_bound === 1 ? "sure" : certaintyOf(objects.get(use.id ?? -1));
      const known = lines.get(place);
      if (known === undefined || isStronger(certainty, known.certainty)) {
        lines.set(place, { use, certainty });
      }
    }
    const { left = [], listed = [] } = Object.groupBy(
      lines.values(),
      ({ certainty }) => (certainty === "of_another_class" ? "left" : "listed"),
    );
    const isCut = listed.length > limit;
    if (isCut || found.length < USES_READ_AT_ONCE) {
      return {
        uses: listed.slice(0, limit).map(({ use, certainty }) => ({
          file_path: use.file_path,
          line_start: use.line_start,
          column_start: use.column_start,
          by_name: certainty === "by_name",
        })),
        linesOfOtherClasses: left.length,
        isCut,
      };
    }
  }
}

const isStronger = (a: Certainty, b: Certainty): boolean =>
  FROM_STRONGEST.indexOf(a) < FROM_STRONGEST.indexOf(b);
