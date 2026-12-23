import type { CodemapDatabase } from "../db";

/** Rows about a run, and rows that a user keeps across rebuilds. */
const NOT_COMPARED = new Set([
  "meta",
  "query_baselines",
  "recipe_recency",
  "coverage",
  "file_churn",
  "file_churn_ingest",
]);

/** Row numbers and times, which differ between two equal indexes. */
const NOT_COMPARED_COLUMNS = new Set([
  "id",
  "indexed_at",
  "last_modified",
  "created_at",
  "cycle_id",
]);

const quote = (name: string): string => `"${name}"`;

/**
 * All rows of the index as sorted texts, by table. A column that holds the
 * number of another row shows that row instead, so an updated index and a
 * rebuilt one give the same texts.
 */
export function indexRows(db: CodemapDatabase): Record<string, string[]> {
  const tables = db
    .query<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type = 'table'
         AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'source_fts%'`,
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
        known.set(ids[index]!.id, text);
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
    if (columns.includes("caller_symbol_id")) {
      targets.set("caller_symbol_id", "symbols");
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
            // A row that points into its own table is compared by its place.
            if (target === table) return `${column}=${value !== null}`;
            if (target === undefined || value === null) {
              return `${column}=${String(value)}`;
            }
            return `${column}=(${textsOf(target).get(value) ?? "MISSING"})`;
          })
          .join(" | "),
      );
  };

  return Object.fromEntries(
    tables.map((table) => [table, read(table).toSorted()]),
  );
}
