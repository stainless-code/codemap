import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import {
  createBaseIndexes,
  createResolutionIndexes,
  createTables,
  FILE_MENTIONS_DDL,
  HITS_DDL,
  MODULE_OBJECT_USES_DDL,
  SCHEMA_VERSION,
  UNCERTAIN_USES_DDL,
} from "./db";
import type { CodemapDatabase } from "./db";

const SCHEMA = join(import.meta.dir, "../rust/crates/codemap_db/src/schema");

/**
 * Rust stores the rows of these tables with the number of their file instead of
 * its path. `views.sql` shows them under their old names, with the path.
 */
const NUMBERED = { references: "reference_rows", calls: "call_rows" };

function sqlOf(create: (db: CodemapDatabase) => void): string {
  const statements: string[] = [];
  create({
    run: (sql: string) => statements.push(sql),
  } as unknown as CodemapDatabase);
  return `${statements.join("\n").trim()}\n`;
}

function withNumbers(sql: string): string {
  let numbered = sql;
  for (const [name, rows] of Object.entries(NUMBERED)) {
    numbered = numbered
      .replace(
        new RegExp(
          `(CREATE TABLE IF NOT EXISTS) "?${name}"? (\\([^;]*?)file_path TEXT NOT NULL REFERENCES files\\(path\\)`,
        ),
        `$1 ${rows} $2file INTEGER NOT NULL REFERENCES file_numbers(id)`,
      )
      .replaceAll(new RegExp(` ON "?${name}"?\\([^)]*\\)`, "g"), (on) =>
        on
          .replace(new RegExp(`"?${name}"?`), rows)
          .replace("file_path", "file"),
      )
      .replaceAll(
        new RegExp(`REFERENCES "?${name}"?\\(`, "g"),
        () => `REFERENCES ${rows}(`,
      );
  }
  return numbered;
}

test.each([
  ["tables.sql", withNumbers(sqlOf(createTables))],
  ["indexes.sql", withNumbers(sqlOf(createBaseIndexes))],
  ["link_indexes.sql", withNumbers(sqlOf(createResolutionIndexes))],
  ["version.txt", `${SCHEMA_VERSION}`],
  ["query/hits.sql", HITS_DDL],
  ["query/file_mentions.sql", FILE_MENTIONS_DDL],
  ["query/module_object_uses.sql", MODULE_OBJECT_USES_DDL],
  ["query/uncertain_uses.sql", UNCERTAIN_USES_DDL],
])("the Rust version compiles in the same %s", (name, text) => {
  const path = join(SCHEMA, name);
  if (process.env["UPDATE_CASES"]) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  expect(readFileSync(path, "utf8")).toBe(text);
});

test.each(Object.keys(NUMBERED))(
  "the Rust version shows `%s` with the same columns",
  (name) => {
    const columnsIn = (sql: string) => {
      const db = new Database(":memory:");
      db.run(sql);
      return db.query("SELECT name, type FROM pragma_table_info(?)").all(name);
    };
    const read = (file: string) => readFileSync(join(SCHEMA, file), "utf8");
    expect(columnsIn(read("tables.sql") + read("views.sql"))).toEqual(
      columnsIn(sqlOf(createTables)),
    );
  },
);
