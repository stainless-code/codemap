import { getAdapterForExtension } from "../../src/adapters/builtin";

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
