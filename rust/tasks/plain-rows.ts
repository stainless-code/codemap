import { getAdapterForExtension } from "../../src/adapters/builtin";
import { ScopeNames } from "./scope-names";
import { differencesOf, Findings, inOrderOfRules, show } from "./wanted";
import type { Difference, Row } from "./wanted";

/**
 * The rows of one file in a form that both versions can be compared in. What is
 * missing, false or empty is left out.
 */
export type PlainRows = Record<string, unknown>;

/** Known only after all files were read, or the same for all rows of a file. */
const NOT_HERE = new Set([
  "file_path",
  "child_file_path",
  "resolved_path",
  "base_file_path",
  "base_symbol_id",
]);

/** Stored as JSON, where the order of the keys counts. */
const AS_JSON = new Set(["value_type", "receiver_type"]);

/** The TypeScript version writes 0 and 1. */
const FLAG = /^(?:is|has|in|catch)_|^hasSideEffects$/;

const TABLE_OF_CSS: Record<string, string> = {
  cssVariables: "variables",
  cssClasses: "classes",
  cssKeyframes: "keyframes",
  cssImports: "imports",
};

function plainValue(key: string, value: unknown): unknown {
  if (value == null || value === false) return undefined;
  // SQLite stores half of a surrogate pair as U+FFFD.
  if (typeof value === "string") return value.toWellFormed();
  if (typeof value === "number" && FLAG.test(key)) {
    return value === 0 ? undefined : true;
  }
  if (Array.isArray(value)) {
    return value.length === 0
      ? undefined
      : value.map((row) => plainValue("", row));
  }
  return typeof value === "object" ? plain(value) : value;
}

export function plain(row: object): PlainRows {
  const fields = Object.entries(row)
    .filter(([key]) => !NOT_HERE.has(key))
    .map(([key, value]) => [key, plainValue(key, value)] as const)
    .filter(([, value]) => value !== undefined);
  return Object.fromEntries(fields.sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** What a row gets when it is stored. */
function asStored(table: string, row: object): object {
  const fields = Object.entries(row).map(([key, value]) => {
    if (AS_JSON.has(key) && value != null) return [key, JSON.stringify(value)];
    const isNumberedName = table === "typeMembers" && key === "name";
    return [key, isNumberedName ? String(value) : value];
  });
  const isImport = table === "imports";
  return { ...(isImport && { kind: "import" }), ...Object.fromEntries(fields) };
}

/** What the TypeScript version finds in a file. */
export function typescriptRows(path: string, source: string): PlainRows {
  const extension = path.slice(path.lastIndexOf(".")).toLowerCase();
  const {
    category,
    cssImportSources: _,
    ...tables
  } = getAdapterForExtension(extension)!.parse({
    absPath: path,
    relPath: path,
    source,
    captureEditPositions: true,
  });
  const rows = Object.entries(tables).map(([table, found]) => [
    TABLE_OF_CSS[table] ?? table,
    Array.isArray(found) && category !== "css"
      ? found.map((row) => asStored(table, row))
      : found,
  ]);
  return plain(Object.fromEntries(rows) as object);
}

const tableOf = (name: string) =>
  name === "tryCatchRows"
    ? "try_catch"
    : name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);

const rowsIn = (rows: unknown): Row[] =>
  rows === undefined ? [] : ((Array.isArray(rows) ? rows : [rows]) as Row[]);

/** An index says which row is meant only as long as no row before it comes or goes. */
function withPlaces(rows: PlainRows): PlainRows {
  const places: Record<string, readonly string[]> = {
    caller_symbol_index: ["line_start", "name_column_start", "kind", "name"],
    import_index: ["line_number", "kind", "source"],
  };
  const targets = {
    caller_symbol_index: rowsIn(rows["symbols"]),
    import_index: rowsIn(rows["imports"]),
  };
  const placeOf = (column: keyof typeof targets, index: unknown) => {
    const row = targets[column][Number(index)] ?? {};
    return places[column]!.map((name) => row[name]).join(" ");
  };
  const scopes = new ScopeNames(rowsIn(rows["scopes"]));
  const tables = Object.entries(rows).map(([table, found]) => [
    table,
    rowsIn(found).map((row) =>
      Object.fromEntries(
        Object.entries(scopes.put(table, row)).map(([column, value]) => [
          column,
          column in targets
            ? placeOf(column as keyof typeof targets, value)
            : value,
        ]),
      ),
    ),
  ]);
  return Object.fromEntries(tables) as PlainRows;
}

/** Ids come from the order of the rows, so what is the same has to be in the same one. */
function isInOrder(
  before: readonly Row[],
  after: readonly Row[],
  differences: readonly Difference[],
): boolean {
  const changed = new Set(
    differences.flatMap(({ before, after }) => [before, after]),
  );
  const [should, is] = [before, after].map((rows) =>
    JSON.stringify(rows.filter((row) => !changed.has(row))),
  );
  return should === is;
}

/** What both versions find in a file, and which differences nobody wants. */
export function compareRows(
  before: PlainRows,
  after: PlainRows,
  place: "cases" | "projects",
) {
  const [typescript, rust] = [withPlaces(before), withPlaces(after)];
  const findings = new Findings(place);
  const differences: { table: string; text: string }[] = [];
  let rows = 0;
  const names = [...Object.keys(typescript), ...Object.keys(rust)];
  const nameOf = new Map(names.map((name) => [tableOf(name), name]));
  for (const table of inOrderOfRules(nameOf.keys())) {
    const name = nameOf.get(table)!;
    const [should, is] = [rowsIn(typescript[name]), rowsIn(rust[name])];
    rows += should.length;
    const found = differencesOf(table, should, is);
    const known = findings.unknown.length;
    findings.add(found);
    const unknown = findings.unknown.slice(known);
    if (unknown.length > 0) {
      const text = `${unknown.length} rows, first\n  ${show(unknown[0]!)}`;
      differences.push({ table, text });
    } else if (!isInOrder(should, is, found)) {
      differences.push({ table, text: "the rows are in another order" });
    }
  }
  return { rows, findings, differences };
}
