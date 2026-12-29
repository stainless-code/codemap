import type { CodemapDatabase } from "../db";
import { memberNameOf } from "./class-members";
import { placeOf } from "./impact-notes";
import { findModuleObjectUses } from "./module-object-uses";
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
  WHERE r.is_write = 0 AND ${NOT_IMPORT_OR_EXPORT_SQL}`;

export type PropertyKind =
  | "property"
  | "getter"
  | "setter"
  | "getter and setter";

function propertyKindOf(
  definitions: readonly { kind: string }[],
): PropertyKind | undefined {
  const kinds = new Set(definitions.map(({ kind }) => kind));
  const isGetter = kinds.delete("getter");
  const isSetter = kinds.delete("setter");
  const isProperty = kinds.delete("property");
  if (kinds.size > 0) return undefined;
  if (isProperty) return "property";
  if (isGetter) return isSetter ? "getter and setter" : "getter";
  return isSetter ? "setter" : undefined;
}

type NamedDefinition = { kind: string } & Parameters<typeof memberNameOf>[0];

export interface PropertyTarget<Definition> {
  kind: PropertyKind;
  isPrivate: boolean;
  definitions: readonly Definition[];
  privateNamesakes: readonly Definition[];
}

export function propertyAmong<Definition extends NamedDefinition>(
  definitions: readonly Definition[],
  asksPrivate: boolean,
): PropertyTarget<Definition> | undefined {
  const { named = [], others = [] } = Object.groupBy(
    definitions.filter(({ kind }) => kind !== "param"),
    (definition) =>
      memberNameOf(definition).isPrivate === asksPrivate ? "named" : "others",
  );
  const picked = named.length > 0 ? named : others;
  const kind = propertyKindOf(picked);
  return (
    kind && {
      kind,
      isPrivate: asksPrivate === named.length > 0,
      definitions: picked,
      privateNamesakes: !asksPrivate && named.length > 0 ? others : [],
    }
  );
}

export interface NoFunction {
  what: string;
  mayHoldFunction: boolean;
  uses: { file_path: string; line_start: number }[];
}

export function readNoFunction(
  db: CodemapDatabase,
  ids: Iterable<number>,
): NoFunction | undefined {
  const symbolIds = [...ids];
  const targets = JSON.stringify(symbolIds);
  const kinds = db
    .query<{ kind: string; may_be_called: number }>(KINDS_SQL)
    .all(targets);
  const [first] = kinds;
  const what = first && NAMES_OF_KINDS.get(first.kind);
  if (what === undefined || kinds.some(({ kind }) => kind !== first?.kind)) {
    return undefined;
  }
  const mayHoldFunction = kinds.some(
    ({ may_be_called }) => may_be_called === 1,
  );
  const uses = [
    ...db
      .query<{ file_path: string; line_start: number }>(USES_SQL)
      .all(targets),
    ...(mayHoldFunction ? [] : findModuleObjectUses(db, symbolIds).uses),
  ].map(({ file_path, line_start }) => ({ file_path, line_start }));
  return {
    what,
    mayHoldFunction,
    uses: [...new Map(uses.map((use) => [placeOf(use), use])).values()].sort(
      (a, b) =>
        a.file_path.localeCompare(b.file_path) || a.line_start - b.line_start,
    ),
  };
}
