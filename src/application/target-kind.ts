import type { CodemapDatabase } from "../db";
import { NOT_IMPORT_OR_EXPORT_SQL } from "./reference-sql";

const NAMES_OF_KINDS: ReadonlyMap<string, string> = new Map([
  ["const", "a constant"],
  ["enum", "an enum"],
  ["interface", "an interface"],
  ["let", "a variable"],
  ["type", "a type"],
  ["var", "a variable"],
]);

const KINDS_SQL = `
  SELECT DISTINCT s.kind, s.kind = 'const' AND s.value IS NULL OR s.kind IN ('let', 'var') AS may_be_called
  FROM json_each(?) target CROSS JOIN symbols s ON s.id = target.value`;

const USES_SQL = `
  SELECT DISTINCT r.file_path, r.line_start
  FROM json_each(?) target
  CROSS JOIN bindings b ON b.resolved_symbol_id = target.value
  CROSS JOIN "references" r ON r.id = b.reference_id
  WHERE r.is_write = 0 AND ${NOT_IMPORT_OR_EXPORT_SQL}
  ORDER BY r.file_path, r.line_start`;

export interface NoFunction {
  what: string;
  mayHoldFunction: boolean;
  uses: { file_path: string; line_start: number }[];
}

export function readNoFunction(
  db: CodemapDatabase,
  ids: Iterable<number>,
): NoFunction | undefined {
  const targets = JSON.stringify([...ids]);
  const kinds = db
    .query<{ kind: string; may_be_called: number }>(KINDS_SQL)
    .all(targets);
  const [first] = kinds;
  const what = first && NAMES_OF_KINDS.get(first.kind);
  if (what === undefined || kinds.some(({ kind }) => kind !== first?.kind)) {
    return undefined;
  }
  return {
    what,
    mayHoldFunction: kinds.some(({ may_be_called }) => may_be_called === 1),
    uses: db
      .query<{ file_path: string; line_start: number }>(USES_SQL)
      .all(targets),
  };
}
