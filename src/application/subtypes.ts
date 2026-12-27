import type { CodemapDatabase } from "../db";
import type { ImpactNode } from "./impact-engine";

export const isSubtype = ({ edge }: ImpactNode): boolean =>
  edge === "extended_by" || edge === "implemented_by";

const SUBTYPES_SQL = `
  SELECT s.id, h.child_name AS name, h.child_file_path AS file_path,
         h.child_line_start AS line_start, h.relation
  FROM json_each(?) base
  CROSS JOIN type_heritage h ON h.base_symbol_id = base.value
  LEFT JOIN symbols s ON s.name = h.child_name AND s.file_path = h.child_file_path
    AND s.class_scope_id = h.child_class_scope_id AND s.kind IN ('class', 'interface')
  ORDER BY h.child_file_path, h.child_line_start`;

const UNRESOLVED_SUBTYPES_SQL = `
  SELECT child_name AS name, child_file_path AS file_path, child_line_start AS line_start
  FROM type_heritage
  WHERE base_simple_name = ? AND resolution_kind IN ('unresolved', 'qualified-unresolved')
    AND EXISTS (
      SELECT 1 FROM json_each(?) target CROSS JOIN symbols s ON s.id = target.value
      WHERE s.kind IN ('class', 'interface', 'type'))
  ORDER BY child_file_path, child_line_start`;

interface Subtype {
  id: number | null;
  name: string;
  file_path: string;
  line_start: number;
  relation: "extends" | "implements";
}

export function findSubtypes(
  db: CodemapDatabase,
  targetIds: Iterable<number>,
  depthLimit: number,
): ImpactNode[] {
  const below = db.query<Subtype>(SUBTYPES_SQL);
  const seen = new Set(targetIds);
  const found: ImpactNode[] = [];
  let bases = [...seen];
  for (let depth = 1; depth <= depthLimit && bases.length > 0; depth++) {
    const next: number[] = [];
    for (const { id, relation, ...place } of below.all(JSON.stringify(bases))) {
      if (id !== null) {
        if (seen.has(id)) continue;
        seen.add(id);
        next.push(id);
      }
      found.push({
        depth,
        direction: "up",
        edge: relation === "extends" ? "extended_by" : "implemented_by",
        kind: "symbol",
        ...place,
      });
    }
    bases = next;
  }
  return found;
}

export const findUnresolvedSubtypes = (
  db: CodemapDatabase,
  name: string,
  targetIds: Iterable<number>,
): Pick<Subtype, "name" | "file_path" | "line_start">[] =>
  db
    .query<Subtype>(UNRESOLVED_SUBTYPES_SQL)
    .all(name, JSON.stringify([...targetIds]));
