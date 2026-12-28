import type { CodemapDatabase } from "../db";
import { KNOWN_KEY_SQL } from "./calls-through-keys";
import type { Importable } from "./importable-steps";
import { NOT_IMPORT_OR_EXPORT_SQL } from "./reference-sql";
import type { StepCall } from "./unnamed-interfaces";

const CALLS_THROUGH_OPEN_KEYS_SQL = `
  WITH open_keys(call_id, file_path, way) AS MATERIALIZED (
    SELECT c.id, c.file_path, IIF(object.id IS NULL, c.receiver_type, object.value_type)
    FROM calls c
    LEFT JOIN symbols object ON object.id = c.receiver_symbol_id
    WHERE c.callee_resolution_kind = 'key' AND ${KNOWN_KEY_SQL} IS NULL
      AND (object.id IS NULL OR json_type(object.value_type) = 'array')
  ),
  starts(call_id, file_path, way, symbol_id, is_foreign) AS MATERIALIZED (
    SELECT k.*, b.resolved_symbol_id,
           b.reference_id IS NOT NULL AND b.resolved_symbol_id IS NULL
             AND k.way ->> 0 != 'require' AND NOT EXISTS (
               SELECT 1 FROM import_specifiers p CROSS JOIN imports i ON i.id = p.import_id
               WHERE p.local_name = k.way ->> 0 AND p.file_path = k.file_path
                 AND i.resolved_path IS NOT NULL)
    FROM open_keys k
    LEFT JOIN bindings b ON b.reference_id = (
      SELECT r.id FROM "references" r CROSS JOIN bindings to_name ON to_name.reference_id = r.id
      WHERE r.name = k.way ->> 0 AND r.file_path = k.file_path
      ORDER BY to_name.resolved_symbol_id IS NULL
      LIMIT 1)
  ),
  origins(call_id, file_path, line_start, line_end) AS MATERIALIZED (
    SELECT s.call_id, COALESCE(maker.file_path, s.file_path),
           COALESCE(maker.line_start, 0), COALESCE(maker.line_end, 1000000000)
    FROM starts s
    LEFT JOIN symbols maker ON maker.kind IN ('function', 'method') AND maker.id = CASE
      WHEN json_type(s.way, '$[1]') = 'array' THEN s.symbol_id
      WHEN json_type(s.way, '$[2]') = 'array' THEN (
        SELECT m.id FROM symbols m
        WHERE m.name = substr(s.way ->> 1, 2) AND m.file_path = s.file_path
          AND m.class_scope_id = s.way ->> '$[0].this')
      END
    WHERE maker.id IS NOT NULL OR NOT s.is_foreign
  ),
  holders(step, name, file_path) AS MATERIALIZED (
    SELECT row.value ->> 'step', s.name, s.file_path
    FROM json_each(?) row CROSS JOIN symbols s ON s.id = row.value ->> 'symbol_id'
    WHERE EXISTS (SELECT 1 FROM origins)
    UNION
    SELECT row.value ->> 'step', 'default', row.value ->> 'file_path' FROM json_each(?) row
  ),
  exported(step, module, name) AS MATERIALIZED (
    SELECT h.step, e.file_path, e.name
    FROM holders h
    CROSS JOIN exports e ON e.file_path = h.file_path AND e.is_re_export = 0
      AND h.name IN (e.re_export_imported_name, e.name)
  ),
  offered(step, module, name) AS MATERIALIZED (
    SELECT step, file_path, name FROM holders
    UNION
    SELECT step, module, name FROM exported
    UNION
    SELECT e.step, r.from_file, r.from_name
    FROM exported e
    CROSS JOIN re_export_chains r ON r.to_file = e.module AND r.to_name IN (e.name, '*')
  ),
  near(call_id, module) AS MATERIALIZED (
    SELECT call_id, file_path FROM origins
    UNION
    SELECT o.call_id, d.to_path
    FROM origins o CROSS JOIN dependencies d ON d.from_path = o.file_path
  ),
  used(call_id, module, name) AS MATERIALIZED (
    SELECT o.call_id, f.module, f.name
    FROM (SELECT DISTINCT module, name FROM offered) f
    CROSS JOIN near n ON n.module = f.module
    CROSS JOIN origins o ON o.call_id = n.call_id
    WHERE EXISTS (
      SELECT 1 FROM (
        SELECT f.name AS name
        UNION ALL
        SELECT p.local_name
        FROM import_specifiers p CROSS JOIN imports i ON i.id = p.import_id
        WHERE p.imported_name = f.name AND p.file_path = o.file_path
          AND i.resolved_path = f.module
      ) known
      CROSS JOIN "references" r ON r.name = known.name AND r.file_path = o.file_path
        AND r.kind != 'type' AND +r.line_start BETWEEN o.line_start AND o.line_end
      WHERE ${NOT_IMPORT_OR_EXPORT_SQL})
  )
  SELECT DISTINCT f.step, u.call_id
  FROM used u CROSS JOIN offered f ON f.module = u.module AND f.name = u.name`;

export function findCallsThroughOpenKeys(
  db: CodemapDatabase,
  importables: readonly Importable[],
  stepsOfObjects: readonly { step: number; file_path: string }[],
): StepCall[] {
  if (stepsOfObjects.length === 0) return [];
  const inObjects = new Set(stepsOfObjects.map(({ step }) => step));
  const holders = importables.filter(({ step }) => inObjects.has(step));
  const held = new Set(holders.map(({ step }) => step));
  return db
    .query<StepCall>(CALLS_THROUGH_OPEN_KEYS_SQL)
    .all(
      JSON.stringify(holders),
      JSON.stringify(
        stepsOfObjects
          .filter(({ step }) => !held.has(step))
          .map(({ step, file_path }) => ({ step, file_path })),
      ),
    );
}
