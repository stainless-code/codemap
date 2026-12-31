#!/usr/bin/env bun
import { openCodemapDatabase } from "../../src/sqlite-db";
import type { CodemapDatabase } from "../../src/sqlite-db";
import { ScopeNames } from "./scope-names";
import { Findings, inOrderOfRules, KEYS, show } from "./wanted";
import type { Row } from "./wanted";

const USAGE = `usage: bun rust/tasks/compare.ts <expected.db> <actual.db> [table...]

Compares two indexes row by row, ids and times aside. Without tables: all of
them. A table may leave out columns: files-is_barrel,has_side_effects. What the
Rust version does better on purpose, see wanted.ts, is only counted. Exit code 1
if anything else differs.`;

const SHOWN = Number(process.env["SHOWN"] ?? 3);

/** What a run records about itself, and what isn't from the files. */
const NOT_COMPARED = new Set([
  "coverage",
  "file_numbers",
  "meta",
  "query_baselines",
  "recipe_recency",
]);
const TIMES_AND_IDS = [
  "computed_at",
  "created_at",
  "cycle_id",
  "id",
  "indexed_at",
  "last_modified",
];

const LINKS_WITHOUT_KEY: Record<string, string> = {
  caller_symbol_id: "symbols",
  parent_element_id: "jsx_elements",
  receiver_symbol_id: "symbols",
};

/** Where Rust has the rows of a view, see `views.sql`. */
const STORED: Record<string, string> = {
  calls: "call_rows",
  references: "reference_rows",
};
const SHOWN_AS = new Map(
  Object.entries(STORED).map(([name, rows]) => [rows, name]),
);

const quote = (name: string): string => `"${name}"`;

class Index {
  readonly #db: CodemapDatabase;
  readonly #places = new Map<string, Map<unknown, string>>();
  readonly #scopes: ScopeNames;

  constructor(path: string) {
    this.#db = openCodemapDatabase(path, true);
    const scopes = "SELECT * FROM scopes ORDER BY file_path, local_id";
    this.#scopes = new ScopeNames(this.#db.query<Row>(scopes).all());
  }

  tables(): string[] {
    return this.#db
      .query<{ name: string }>(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`,
      )
      .all()
      .map(({ name }) => SHOWN_AS.get(name) ?? name)
      .filter((name) => !NOT_COMPARED.has(name));
  }

  #columns(table: string): string[] {
    return this.#db
      .query<{ name: string }>("SELECT name FROM pragma_table_info(?)")
      .all(table)
      .map(({ name }) => name)
      .filter((name) => !TIMES_AND_IDS.includes(name));
  }

  #placesOf(table: string): Map<unknown, string> {
    let known = this.#places.get(table);
    if (known === undefined) {
      const place = (KEYS[table] ?? this.#columns(table)).map(quote).join(", ");
      const rows = this.#db
        .query<{ id: number; place: string }>(
          `SELECT id, concat_ws(' ', ${place}) AS place FROM ${quote(table)}`,
        )
        .all();
      known = new Map(rows.map((row) => [row.id, row.place]));
      this.#places.set(table, known);
    }
    return known;
  }

  rows(table: string, leftOut: readonly string[]): Row[] {
    const links = new Map(
      this.#db
        .query<{ from: string; table: string }>(
          `SELECT "from", "table" FROM sqlite_master m, pragma_foreign_key_list(m.name)
           WHERE m.name IN (?, ?) AND "table" NOT IN ('files', 'file_numbers')`,
        )
        .all(table, STORED[table] ?? table)
        .map((link) => [link.from, SHOWN_AS.get(link.table) ?? link.table]),
    );
    const columns = this.#columns(table).filter(
      (name) => !leftOut.includes(name),
    );
    for (const column of columns) {
      const target = LINKS_WITHOUT_KEY[column];
      if (target !== undefined) links.set(column, target);
    }
    const linked = columns.flatMap((column) => {
      const target = links.get(column);
      return target === undefined ? [] : [{ column, target }];
    });
    const rows = this.#db
      .query<Row>(
        `SELECT ${columns.map(quote).join(", ")} FROM ${quote(table)}`,
      )
      .all();
    for (const row of rows) {
      for (const { column, target } of linked) {
        const value = row[column];
        if (value === null) continue;
        row[column] =
          target === table || (this.#placesOf(target).get(value) ?? "MISSING");
      }
    }
    return rows.map((row) => this.#scopes.put(table, row));
  }
}

const [expectedPath, actualPath, ...wanted] = process.argv.slice(2);
if (expectedPath === undefined || actualPath === undefined) {
  console.error(USAGE);
  process.exit(2);
}
const expected = new Index(expectedPath);
const actual = new Index(actualPath);
const known = new Set([...expected.tables(), ...actual.tables()]);
const tables = wanted.length > 0 ? wanted : inOrderOfRules(known);

const findings = new Findings("projects");
let different = 0;
let same = 0;
for (const name of tables) {
  const [table = "", left = ""] = name.split("-");
  if (!known.has(table)) {
    console.error(`There is no table ${table}.\n\n${USAGE}`);
    process.exit(2);
  }
  const columns = left.split(",").filter(Boolean);
  const should = expected.rows(table, columns);
  const is = actual.rows(table, columns);
  const before = findings.unknown.length;
  const differences = findings.compare(table, should, is);
  const unknown = findings.unknown.slice(before);
  same += should.length - differences.filter((found) => found.before).length;
  if (unknown.length === 0) continue;
  different++;
  console.log(
    `${table}: ${should.length} rows, ${unknown.length} differ in a way that isn't wanted`,
  );
  for (const one of unknown.slice(0, SHOWN)) console.log(`  ${show(one)}`);
}
for (const [name, count] of findings.wanted) {
  console.log(`wanted: ${count} rows, ${name}`);
}
console.log(
  `${tables.length - different} of ${tables.length} tables are the same (${same} rows)`,
);
process.exit(different > 0 ? 1 : 0);
