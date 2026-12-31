import type { CodemapDatabase } from "../db";

export const RECORDED_TABLES = [
  "query_baselines",
  "recipe_recency",
  "coverage",
  "file_churn",
];

const NOT_COMPARED = new Set(["meta", ...RECORDED_TABLES]);

const TIMES_AND_PLACES = [
  "indexed_at",
  "files_listed_at",
  "import_folders",
  "index_settings",
  "index_fingerprint",
  "project_root",
  "tsconfig_files",
  "run",
];

const NOT_COMPARED_COLUMNS = new Set([
  "id",
  "indexed_at",
  "last_modified",
  "created_at",
  "cycle_id",
]);

const LINKS_WITHOUT_KEY = [
  ["caller_symbol_id", "symbols"],
  ["receiver_symbol_id", "symbols"],
  ["parent_element_id", "jsx_elements"],
] as const;

const quote = (name: string): string => `"${name}"`;

export const beginningAndHash = (row: string): string =>
  `${row.slice(0, 80)}… #${Bun.hash(row).toString(36)}`;

export function rowReader(
  db: CodemapDatabase,
  writeLinkedRow: (row: string) => string,
): { tables: string[]; rowsOf: (table: string) => string[] } {
  const tables = db
    .query<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'table'
         AND name NOT LIKE 'sqlite_%'`,
    )
    .all()
    .map(({ name }) => name)
    .filter((name) => !NOT_COMPARED.has(name));

  const texts = new Map<string, Map<unknown, string>>();
  const textsOf = (table: string): Map<unknown, string> => {
    let known = texts.get(table);
    if (known === undefined) {
      known = new Map();
      texts.set(table, known);
      const ids = db
        .query<{ id: number | null }>(
          `SELECT id FROM ${quote(table)} ORDER BY id`,
        )
        .all();
      for (const [index, text] of read(table).entries()) {
        known.set(ids[index]!.id, writeLinkedRow(text));
      }
    }
    return known;
  };

  const read = (table: string): string[] => {
    const columns = db
      .query<{ name: string }>("SELECT name FROM pragma_table_info(?)")
      .all(table)
      .map(({ name }) => name);
    const targets = new Map(
      db
        .query<{ from: string; table: string }>(
          `SELECT "from", "table" FROM pragma_foreign_key_list(?) WHERE "table" <> 'files'`,
        )
        .all(table)
        .map((key) => [key.from, key.table]),
    );
    for (const [column, target] of LINKS_WITHOUT_KEY) {
      if (columns.includes(column)) targets.set(column, target);
    }
    return db
      .query<Record<string, unknown>>(
        `SELECT * FROM ${quote(table)}${columns.includes("id") ? " ORDER BY id" : ""}`,
      )
      .all()
      .map((row) =>
        columns
          .filter((column) => !NOT_COMPARED_COLUMNS.has(column))
          .map((column) => {
            const target = targets.get(column);
            const value = row[column];
            if (target === table) return `${column}=${value !== null}`;
            if (target === undefined || value === null) {
              return `${column}=${String(value)}`;
            }
            return `${column}=(${textsOf(target).get(value) ?? "MISSING"})`;
          })
          .join(" | "),
      );
  };

  return { tables, rowsOf: (table) => read(table).toSorted() };
}

export function indexRows(db: CodemapDatabase): Record<string, string[]> {
  const { tables, rowsOf } = rowReader(db, (row) => row);
  return Object.fromEntries(tables.map((table) => [table, rowsOf(table)]));
}

export function recordedRows(db: CodemapDatabase): Record<string, unknown> {
  const meta = db
    .query<{ key: string; value: string }>("SELECT key, value FROM meta")
    .all()
    .filter(({ key }) => !TIMES_AND_PLACES.includes(key))
    .map(({ key, value }) => [key, value]);
  const recorded = RECORDED_TABLES.map((table) => [
    table,
    db
      .query<Record<string, unknown>>(`SELECT * FROM ${table} ORDER BY 1, 2`)
      .all()
      .map((row) => ({ ...row, computed_at: null })),
  ]);
  return {
    ...Object.fromEntries(recorded),
    meta: Object.fromEntries(meta),
  };
}
