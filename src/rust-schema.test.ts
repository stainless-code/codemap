import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { NUMBERED, SCHEMA, withNumbers } from "../rust/tasks/file-numbers";
import {
  createBaseIndexes,
  createResolutionIndexes,
  createTables,
  FILE_MENTIONS_DDL,
  HITS_DDL,
  MODULE_OBJECT_USES_DDL,
  SCHEMA_VERSION,
  ENV_FILE_VARIABLES_DDL,
  UNCERTAIN_USES_DDL,
} from "./db";
import type { CodemapDatabase } from "./db";

function sqlOf(create: (db: CodemapDatabase) => void): string {
  const statements: string[] = [];
  create({
    run: (sql: string) => statements.push(sql),
  } as unknown as CodemapDatabase);
  return `${statements.join("\n").trim()}\n`;
}

/**
 * External: a name without `main` would mean the temporary view.
 * https://www.sqlite.org/lang_naming.html
 */
const withIndexesInMain = (sql: string): string =>
  sql.replaceAll(/EXISTS (?=\w+ ON "?(?:calls|references)"?\()/g, "$&main.");

test.each([
  ["tables.sql", withNumbers(sqlOf(createTables))],
  ["indexes.sql", withIndexesInMain(withNumbers(sqlOf(createBaseIndexes)))],
  [
    "link_indexes.sql",
    withIndexesInMain(withNumbers(sqlOf(createResolutionIndexes))),
  ],
  ["version.txt", `${SCHEMA_VERSION}`],
  ["query/hits.sql", HITS_DDL],
  ["query/file_mentions.sql", FILE_MENTIONS_DDL],
  ["query/module_object_uses.sql", MODULE_OBJECT_USES_DDL],
  ["query/uncertain_uses.sql", UNCERTAIN_USES_DDL],
  ["query/env_file_variables.sql", ENV_FILE_VARIABLES_DDL],
])("the Rust version compiles in the same %s", (name, text) => {
  const path = join(SCHEMA, name);
  if (process.env["UPDATE_CASES"]) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  expect(readFileSync(path, "utf8")).toBe(text);
});

test.each(NUMBERED)(
  "the Rust version shows `%s` with the same columns",
  (name) => {
    const columnsIn = (sql: string) => {
      const db = new Database(":memory:");
      db.run(sql);
      return db.query("SELECT name, type FROM pragma_table_info(?)").all(name);
    };
    const read = (file: string) => readFileSync(join(SCHEMA, file), "utf8");
    expect(
      columnsIn(
        ["tables.sql", "file_numbers.sql", "views.sql"].map(read).join("\n"),
      ),
    ).toEqual(columnsIn(sqlOf(createTables)));
  },
);
