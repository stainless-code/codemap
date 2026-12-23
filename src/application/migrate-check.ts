import type { CodemapDatabase } from "../db";
import type { ApplyInputRow, SkippedUseRow } from "./apply-engine";
import type { ResolvedRecipeParamValue } from "./recipe-params";
import { RESERVED_WORDS } from "./rename-check";
import { loadRenameExports } from "./rename-exports";
import type { RenameExports } from "./rename-exports";
import { createModuleLookup } from "./rename-modules";
import { brokenFilesWithName, findSkippedRenameUses } from "./rename-skipped";
import { createSourceReader } from "./rename-source";

export interface Refusal {
  refusal: string;
}

/** Why a run must not start, or the places it leaves alone. */
export type ApplyCheck = Refusal | SkippedUseRow[];

interface CheckContext {
  db: CodemapDatabase;
  projectRoot: string;
  values: readonly ResolvedRecipeParamValue[];
  rows: readonly ApplyInputRow[];
}

interface Place {
  file_path: string;
  line_start: number;
  column_start: number;
}

interface Declaration {
  id: number;
  file_path: string;
  kind: string;
  line_start: number;
  scope_local_id: number;
  is_exported: number;
  is_deprecated: number;
}

const NAME = /^[\p{ID_Start}$_][\p{ID_Continue}$]*$/u;
const ATTRIBUTE =
  /^[\p{ID_Start}$_][\p{ID_Continue}$-]*(:[\p{ID_Start}$_][\p{ID_Continue}$-]*)?$/u;
const MEMBER_KINDS = new Set(["method", "property", "getter", "setter"]);

function sortedLines(
  places: Iterable<SkippedUseRow>,
  inFile: ResolvedRecipeParamValue | undefined,
): SkippedUseRow[] {
  const lines = new Map<string, SkippedUseRow>();
  for (const { file_path, line_start } of places) {
    if (typeof inFile === "string" && !file_path.startsWith(inFile)) continue;
    lines.set(`${file_path}:${line_start}`, { file_path, line_start });
  }
  return [...lines.values()].sort(
    (a, b) =>
      (a.file_path < b.file_path ? -1 : a.file_path > b.file_path ? 1 : 0) ||
      a.line_start - b.line_start,
  );
}

function replacementProblem(
  symbol: string,
  replacement: string,
): string | undefined {
  const names = replacement.split(".");
  if (!names.every((name) => NAME.test(name))) {
    return `"${replacement}" is not a name like "clock" or "Date.now".`;
  }
  if (RESERVED_WORDS.has(names[0] ?? "")) {
    return `"${names[0]}" is a reserved word.`;
  }
  return replacement === symbol
    ? `"${symbol}" is already the name.`
    : undefined;
}

/** Same rule as `targets` in `migrate-deprecated.sql`. */
function findDeprecated(
  db: CodemapDatabase,
  symbol: string,
  requireDeprecated: boolean,
): Declaration[] | string {
  const all = db
    .query<Declaration>(
      `SELECT id, file_path, kind, line_start, scope_local_id, is_exported,
              COALESCE(doc_comment, '') LIKE '%@deprecated%' AS is_deprecated
       FROM symbols WHERE name = ? ORDER BY file_path, line_start`,
    )
    .all(symbol);
  const top = all.filter(
    (at) => at.scope_local_id === 0 && !MEMBER_KINDS.has(at.kind),
  );
  const isAlone = (at: Declaration) =>
    top.every(
      (other) => other.file_path !== at.file_path || other.is_deprecated,
    );
  const targets = top.filter((at) =>
    requireDeprecated ? isAlone(at) : at.is_exported || at.is_deprecated,
  );
  if (targets.length > 0) return targets;

  const place = (at: Declaration) => `${at.file_path}:${at.line_start}`;
  const [first] = all;
  if (!first) return `no symbol named "${symbol}".`;
  const mixed = top.find(
    (at) =>
      !at.is_deprecated &&
      top.some(
        (other) => other.is_deprecated && other.file_path === at.file_path,
      ),
  );
  if (mixed) {
    return `${place(mixed)} has the same name and is not @deprecated. Add require_deprecated=false to migrate both.`;
  }
  const member = all.find(
    (at) => MEMBER_KINDS.has(at.kind) && at.is_deprecated,
  );
  if (member) {
    return `${place(member)} is a ${member.kind}. codemap can't find every use of a class member, so it does not migrate it.`;
  }
  return requireDeprecated
    ? `${place(top[0] ?? first)} is not @deprecated. Add require_deprecated=false to migrate it anyway.`
    : `${place(top[0] ?? first)} is not exported.`;
}

/** Uses of a declaration that still carry the old name, or an alias of it. */
function findUses(
  db: CodemapDatabase,
  symbol: string,
  target: Declaration,
): (Place & { name: string })[] {
  return db
    .query<Place & { name: string }>(
      `SELECT r.name, r.file_path, r.line_start, r.column_start
       FROM bindings b
       JOIN "references" r ON r.id = b.reference_id
       JOIN symbols s ON s.id = b.resolved_symbol_id
       WHERE s.id = ?
         AND (r.name = s.name OR EXISTS (
           SELECT 1 FROM import_specifiers i
           WHERE i.file_path = r.file_path AND i.local_name = r.name
             AND i.imported_name IN (?, 'default')))
         AND NOT (r.file_path = s.file_path AND (
           r.line_start = s.name_line AND r.column_start = s.name_column_start
           OR r.line_start > s.line_start AND r.line_start < s.line_end
           OR EXISTS (
             SELECT 1 FROM exports e
             WHERE e.file_path = r.file_path AND e.local_line = r.line_start
               AND e.local_column = r.column_start)))`,
    )
    .all(target.id, symbol);
}

/** Barrels that pass the old name on, but not the replacement. */
function findBarrels(
  db: CodemapDatabase,
  symbol: string,
  replacement: string,
  publishes: (file: string) => boolean,
): SkippedUseRow[] {
  return db
    .query<SkippedUseRow & { target: string }>(
      `SELECT file_path, line_start, re_export_resolved_path AS target
       FROM exports e
       WHERE is_re_export = 1 AND re_export_imported_name = ?
         AND re_export_resolved_path IS NOT NULL
         AND NOT EXISTS (
           SELECT 1 FROM exports x WHERE x.file_path = e.file_path AND x.name = ?)`,
    )
    .all(symbol, replacement)
    .filter((barrel) => publishes(barrel.target));
}

/** An edit that would take the new name from a module that doesn't export it. */
function findMissingExport(
  db: CodemapDatabase,
  rows: readonly ApplyInputRow[],
  replacement: string,
  exports: RenameExports,
): string | undefined {
  const named = db.query<{ module: string | null }>(
    `SELECT i.resolved_path AS module
     FROM import_specifiers s JOIN imports i ON i.id = s.import_id
     WHERE s.file_path = ?1 AND s.kind = 'named'
       AND (s.line = ?2 AND s.column_start = ?3
         OR s.imported_line = ?2 AND s.imported_column = ?3)`,
  );
  const namespace = db.query<{ module: string | null }>(
    `SELECT i.resolved_path AS module
     FROM import_specifiers s JOIN imports i ON i.id = s.import_id
     WHERE s.file_path = ? AND s.kind = 'namespace' AND s.local_name = ?`,
  );
  for (const row of rows) {
    const place = `${row.file_path}:${row.line_start}`;
    const found =
      row.location_kind === "import_specifier"
        ? named.get(row.file_path, row.line_start, Number(row.column_start))
        : row.location_kind === "namespace_member"
          ? namespace.get(row.file_path, row.before_pattern.split(/\??\./)[0]!)
          : undefined;
    const module = found?.module;
    if (module && !exports.exportOf(module, replacement)) {
      return `${module} does not export "${replacement}", which ${place} would take from it. Export it there first, or change the imports by hand.`;
    }
  }
  return undefined;
}

function checkMigrateDeprecated(context: CheckContext): ApplyCheck {
  const { db, projectRoot, values, rows } = context;
  const [symbol, replacement] = [String(values[0]), String(values[1])];
  const [, , inFile, requireDeprecated] = values;
  const refuse = (message: string) => ({
    refusal: `codemap apply migrate-deprecated: ${message}`,
  });
  const problem = replacementProblem(symbol, replacement);
  if (problem) return refuse(problem);
  const targets = findDeprecated(db, symbol, requireDeprecated !== 0);
  if (typeof targets === "string") return refuse(targets);

  const place = (file: string, line: unknown, column: unknown) =>
    `${file}:${String(line)}:${String(column)}`;
  const edited = new Set(
    rows.map((row) => place(row.file_path, row.line_start, row.column_start)),
  );
  // After `import { clock as n }` every `n` is right already.
  const editedAliases = new Set(
    db
      .query<Place & { name: string }>(
        `SELECT file_path, local_name AS name, imported_line AS line_start,
                imported_column AS column_start
         FROM import_specifiers
         WHERE imported_name = ? AND local_name != imported_name AND kind = 'named'`,
      )
      .all(symbol)
      .filter((at) =>
        edited.has(place(at.file_path, at.line_start, at.column_start)),
      )
      .map((at) => `${at.file_path}:${at.name}`),
  );
  const uses = targets
    .flatMap((target) => findUses(db, symbol, target))
    .filter(
      (use) =>
        !edited.has(place(use.file_path, use.line_start, use.column_start)) &&
        !editedAliases.has(`${use.file_path}:${use.name}`),
    );

  const reader = createSourceReader(projectRoot);
  const lookup = createModuleLookup(db, projectRoot);
  const exports = loadRenameExports(
    db,
    symbol,
    new Set(targets.map((target) => target.file_path)),
    lookup,
  );
  const missing = replacement.includes(".")
    ? undefined
    : findMissingExport(db, rows, replacement, exports);
  if (missing) return refuse(missing);
  return sortedLines(
    [
      ...uses,
      ...(replacement.includes(".")
        ? []
        : findBarrels(db, symbol, replacement, exports.publishes)),
      ...findSkippedRenameUses({
        db,
        oldName: symbol,
        rows,
        reader,
        exports,
        lookup,
        brokenFiles: brokenFilesWithName(db, symbol, reader),
        unreadFiles: [],
      }),
    ],
    inFile,
  );
}

function checkMigrateJsxProp({ db, values }: CheckContext): ApplyCheck {
  const [oldName, newName, inFile, component] = values;
  if (!ATTRIBUTE.test(String(newName)) || newName === oldName) {
    return {
      refusal: `codemap apply migrate-jsx-prop: "${String(newName)}" is not a new attribute name.`,
    };
  }
  const elementsWithBoth = db
    .query<SkippedUseRow>(
      `SELECT DISTINCT e.file_path, a.line AS line_start
       FROM jsx_attributes a
       JOIN jsx_elements e ON e.id = a.element_id
       JOIN jsx_attributes o ON o.element_id = a.element_id
       WHERE a.name = ? AND o.name = ? AND e.component_name = COALESCE(?, e.component_name)`,
    )
    .all(oldName, newName, component ?? null);
  return sortedLines(elementsWithBoth, inFile);
}

function checkMigrateImportSource({ db, values }: CheckContext): ApplyCheck {
  const [oldSource, , inFile] = values;
  const dynamicLoads = db
    .query<SkippedUseRow>(
      `SELECT file_path, line_start FROM dynamic_imports
       WHERE source_kind = 'literal' AND source_text = ?`,
    )
    .all(oldSource);
  return sortedLines(dynamicLoads, inFile);
}

/** Checks that run before a bundled recipe writes, by recipe id. */
export const MIGRATE_CHECKS: Readonly<
  Record<string, ((context: CheckContext) => ApplyCheck) | undefined>
> = {
  "migrate-deprecated": checkMigrateDeprecated,
  "migrate-jsx-prop": checkMigrateJsxProp,
  "migrate-import-source": checkMigrateImportSource,
};
