import { readFileSync } from "node:fs";
import { join } from "node:path";

export const SCHEMA = join(import.meta.dir, "../crates/codemap_db/src/schema");

/**
 * Rust stores the rows of these tables with the number of their file instead of
 * its path. Views with the same names, `views.sql`, show the path.
 */
export const NUMBERED = ["references", "calls"];

const PATH = "file_path TEXT NOT NULL REFERENCES files(path)";
const NUMBER = "file INTEGER NOT NULL REFERENCES file_numbers(id)";

export const FILE_NUMBERS = readFileSync(
  join(SCHEMA, "file_numbers.sql"),
  "utf8",
);
export const VIEWS = readFileSync(join(SCHEMA, "views.sql"), "utf8");

/** The SQL that makes a table or an index, from one version to the other. */
function change(
  sql: string,
  [from, to]: readonly [string, string],
  [oldColumn, newColumn]: readonly [string, string],
): string {
  let changed = sql;
  for (const name of NUMBERED) {
    const start = `CREATE TABLE (?:IF NOT EXISTS )?"?${name}"? \\(`;
    changed = changed
      .replace(new RegExp(`${start}[^;]*?${RegExp.escape(from)}`), (table) =>
        table.replace(from, to),
      )
      .replaceAll(new RegExp(` ON "?${name}"?\\([^)]*\\)`, "g"), (columns) =>
        columns.replace(new RegExp(`\\b${oldColumn}\\b`), newColumn),
      );
  }
  return changed;
}

export const withNumbers = (sql: string): string =>
  change(sql, [PATH, NUMBER], ["file_path", "file"]);

export const withPaths = (sql: string): string =>
  change(sql, [NUMBER, PATH], ["file", "file_path"]);
