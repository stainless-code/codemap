import { posix } from "node:path";

import type { CodemapDatabase } from "../db";
import type { StepUse, WalkStep } from "./possible-calls";
import {
  createUnfollowedImportCheck,
  isNamedLikeFile,
} from "./unfollowed-aliases";

export interface Importable {
  step: number;
  symbol_id: number;
  is_target: boolean;
}

const HOLDERS_SQL = `
  WITH holders(step, is_target, id, name) AS MATERIALIZED (
    SELECT step.value ->> 'step', step.value ->> 'is_target', s.id, s.name
    FROM json_each(?) step
    CROSS JOIN symbols s ON s.name = step.value ->> 'holder'
      AND s.file_path = step.value ->> 'file_path' AND s.scope_local_id = 0
  )
  SELECT step, id AS symbol_id FROM holders
  UNION
  SELECT h.step, made.id
  FROM holders h
  CROSS JOIN calls c ON h.is_target AND c.callee_name = h.name AND c.is_constructor_call = 1
    AND c.scope_local_id = 0
  CROSS JOIN "references" r ON r.file_path = c.file_path
    AND r.line_start = c.line_start AND r.column_start = c.column_start
  CROSS JOIN bindings b ON b.reference_id = r.id AND b.resolved_symbol_id = h.id
  CROSS JOIN symbols made ON made.file_path = c.file_path
    AND made.is_exported = 1 AND made.scope_local_id = 0
    AND c.line_start BETWEEN made.line_start AND made.line_end
    AND made.value_type ->> 0 = c.callee_name AND made.value_type ->> 1 = 'new'`;

export function findImportables(
  db: CodemapDatabase,
  steps: readonly WalkStep[],
  objects: ReadonlyMap<number, readonly number[]>,
): Importable[] {
  const holders = steps.flatMap(({ holder, file_path, is_target }, step) =>
    holder ? { step, holder, file_path, is_target } : [],
  );
  return [
    ...steps.flatMap(({ holder, ids }, step) =>
      holder === undefined ? ids.map((symbol_id) => ({ step, symbol_id })) : [],
    ),
    ...(holders.length === 0
      ? []
      : db
          .query<Omit<Importable, "is_target">>(HOLDERS_SQL)
          .all(JSON.stringify(holders))),
    ...[...objects].flatMap(([symbol_id, inside]) =>
      inside.map((step) => ({ step, symbol_id })),
    ),
  ].map((row) => ({ ...row, is_target: steps[row.step]!.is_target }));
}

const WANTED_SQL = `wanted(step, symbol_id, name, file_path) AS MATERIALIZED (
    SELECT row.value ->> 'step', s.id, s.name, s.file_path
    FROM json_each(?) row CROSS JOIN symbols s ON s.id = row.value ->> 'symbol_id'
  )`;

const IMPORTED_IN_COMPONENTS_SQL = `
  WITH ${WANTED_SQL},
  files(file_path) AS (SELECT DISTINCT file_path FROM wanted),
  offered(file_path, module) AS (
    SELECT file_path, file_path FROM files
    UNION
    SELECT r.to_file, r.from_file
    FROM files f CROSS JOIN re_export_chains r ON r.to_file = f.file_path
  ),
  loaded(module) AS MATERIALIZED (
    SELECT o.module
    FROM (SELECT DISTINCT module FROM offered) o
    WHERE EXISTS (
      SELECT 1 FROM imports i
      CROSS JOIN import_only_files f ON f.path = i.file_path
      WHERE i.resolved_path = o.module)
  ),
  uses AS MATERIALIZED (
    SELECT w.step, u.file_path, u.line_start
    FROM wanted w CROSS JOIN import_only_uses u ON u.symbol_id = w.symbol_id
    WHERE w.file_path IN (
      SELECT o.file_path FROM offered o WHERE o.module IN (SELECT module FROM loaded))
  )
  SELECT step, file_path, MIN(line_start) AS line_start
  FROM uses
  GROUP BY step, file_path
  ORDER BY step, file_path`;

export const findImportsInComponents = (
  db: CodemapDatabase,
  importables: readonly Importable[],
): StepUse[] =>
  db
    .query<StepUse>(IMPORTED_IN_COMPONENTS_SQL)
    .all(JSON.stringify(importables));

const IMPORTS_TO_NO_FILE_SQL = `
  WITH ${WANTED_SQL},
  offered(step, name, file_path) AS MATERIALIZED (
    SELECT w.step, e.name, w.file_path
    FROM wanted w
    CROSS JOIN exports e ON e.file_path = w.file_path AND e.is_re_export = 0
      AND COALESCE(e.re_export_imported_name, e.name) = w.name
    UNION
    SELECT w.step, r.from_name, r.from_file
    FROM wanted w
    CROSS JOIN re_export_chains r ON r.to_file = w.file_path AND r.to_name = w.name
  ),
  found(name, file_path, line_start, source) AS (
    SELECT p.imported_name, p.file_path, p.line, i.source
    FROM (SELECT DISTINCT name FROM offered) o
    CROSS JOIN import_specifiers p ON p.imported_name = o.name AND +p.is_type_only = 0
    CROSS JOIN imports i ON i.id = p.import_id AND i.resolved_path IS NULL
      AND i.is_type_only = 0
    UNION
    SELECT e.re_export_imported_name, e.file_path, e.line_start, e.re_export_source
    FROM exports e
    WHERE e.is_re_export = 1 AND e.re_export_resolved_path IS NULL
      AND e.is_type_only = 0
      AND e.re_export_imported_name IN (SELECT name FROM offered)
  )
  SELECT o.step, f.*, o.file_path AS offered_by
  FROM found f CROSS JOIN offered o ON o.name = f.name
  ORDER BY o.step, f.file_path, f.line_start`;

export function findImportsToNoFile(
  db: CodemapDatabase,
  importables: readonly Importable[],
): StepUse[] {
  const isUnfollowed = createUnfollowedImportCheck(db);
  return db
    .query<StepUse & { name: string; source: string; offered_by: string }>(
      IMPORTS_TO_NO_FILE_SQL,
    )
    .all(JSON.stringify(importables.filter(({ is_target }) => is_target)))
    .filter(
      ({ name, source, offered_by }) =>
        isUnfollowed(source) &&
        (name !== "default" || isNamedLikeFile(source, offered_by)),
    );
}

const IS_IMPORTED_BY_ITSELF_SQL = `
  SELECT 1
  FROM json_each(?) folder
  WHERE EXISTS (
      SELECT 1 FROM json_each('["ts","js","mts","mjs","cts","cjs"]') ending
      CROSS JOIN files f ON f.path = folder.value || 'nuxt.config.' || ending.value)
    OR EXISTS (
      SELECT 1 FROM declared_packages d
      WHERE d.declared_in = folder.value || 'package.json'
        AND d.package = 'unplugin-auto-import')`;

/** External: https://nuxt.com/docs/guide/concepts/auto-imports and https://github.com/unplugin/unplugin-auto-import */
export function mayBeImportedByItself(
  db: CodemapDatabase,
  importables: readonly Importable[],
): boolean {
  const ids = importables
    .filter(({ is_target }) => is_target)
    .map(({ symbol_id }) => symbol_id);
  const files = db
    .query<{ file_path: string }>(
      "SELECT DISTINCT s.file_path FROM json_each(?) id CROSS JOIN symbols s ON s.id = id.value AND s.is_exported = 1",
    )
    .all(JSON.stringify(ids));
  const folders = new Set(files.flatMap(({ file_path }) => above(file_path)));
  return (
    db.query(IS_IMPORTED_BY_ITSELF_SQL).get(JSON.stringify([...folders])) !=
    null
  );
}

function above(path: string): string[] {
  const folder = posix.dirname(path);
  return folder === "." ? [""] : [`${folder}/`, ...above(folder)];
}
