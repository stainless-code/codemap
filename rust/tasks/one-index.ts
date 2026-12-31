import * as sqlite from "bun:sqlite";
import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";

import { SCHEMA_VERSION } from "../../src/db";
import { FILE_NUMBERS, NUMBERED, withNumbers, withPaths } from "./file-numbers";
import { noteStart } from "./note-start";

/**
 * Tests fill an index as the TypeScript version does and ask the Rust program,
 * or read what that has written. Both have the same tables, but for the paths in
 * `calls` and `references`. So a test finds the file with paths, and the Rust
 * program finds it with numbers.
 */
type Shape = "paths" | "numbers";

/** The indexes that this test has opened since the Rust program last ran. */
const withTest = new Set<string>();

/** `against-rust.ts` changes the one in `sqlite`. */
export const PlainDatabase = sqlite.Database;

/** A statement that isn't finished would keep the file open after `close`. */
function rowsOf(db: Database, sql: string, ...values: string[]): unknown[][] {
  const statement = db.prepare(sql);
  try {
    return statement.values(...values);
  } finally {
    statement.finalize();
  }
}

const columnsOf = (db: Database, table: string): string[] =>
  rowsOf(db, `SELECT name FROM pragma_table_info('${table}')`).map(
    ([name]) => name as string,
  );

/** Some tests take one of them away. */
const numberedOf = (db: Database): string[] =>
  NUMBERED.filter((table) => columnsOf(db, table).length > 0);

function shapeOf(db: Database): Shape | undefined {
  const [table] = numberedOf(db);
  const hasRest = ["files", "meta"].every((name) => columnsOf(db, name).length);
  if (table === undefined || !hasRest) return undefined;
  const columns = columnsOf(db, table);
  if (columns.includes("file")) return "numbers";
  // Many tests leave the version out.
  const own = String(SCHEMA_VERSION);
  const version = "SELECT value FROM meta WHERE key = 'schema_version'";
  const isOwn = (rowsOf(db, version)[0]?.[0] ?? own) === own;
  return isOwn && columns.includes("file_path") ? "paths" : undefined;
}

/** Makes both tables anew, with the same ids. */
function turn(db: Database, to: Shape): void {
  const isToPaths = to === "paths";
  const change = isToPaths ? withPaths : withNumbers;
  const other: Record<string, string> = {
    file: "(SELECT path FROM file_numbers WHERE id = t.file)",
    file_path: "(SELECT id FROM file_numbers WHERE path = t.file_path)",
  };
  if (!isToPaths) {
    db.run(FILE_NUMBERS);
    db.run("INSERT INTO file_numbers (path) SELECT path FROM files");
  }
  for (const table of numberedOf(db)) {
    const made = rowsOf(
      db,
      `SELECT sql FROM sqlite_schema WHERE tbl_name = ? AND sql IS NOT NULL
       ORDER BY type <> 'table'`,
      table,
    ).map(([sql]) => change(sql as string));
    const columns = columnsOf(db, table).map(
      (name) => other[name] ?? `"${name}"`,
    );
    db.run(made[0]!.replace(/^CREATE TABLE \S+/, "CREATE TABLE turned"));
    db.run(`INSERT INTO turned SELECT ${columns.join()} FROM "${table}" t`);
    db.run(`DROP TABLE "${table}"`);
    db.run(`ALTER TABLE turned RENAME TO "${table}"`);
    for (const sql of made.slice(1)) db.run(sql);
  }
  if (isToPaths) db.run("DROP TRIGGER number_file; DROP TABLE file_numbers;");
}

function turnFile(path: string, to: Shape): void {
  if (!existsSync(path)) return;
  let db: Database | undefined;
  try {
    db = new PlainDatabase(path, { readwrite: true, create: false });
    db.run("PRAGMA busy_timeout = 2000");
    const shape = shapeOf(db);
    if (shape === undefined || shape === to) return;
    // SQLite would delete what leads to the rows of a dropped table.
    db.run("PRAGMA foreign_keys = OFF");
    const turned = db;
    db.transaction(() => turn(turned, to)).immediate();
  } catch {
    // It is no index, or a damaged one, which some tests want.
  } finally {
    db?.close();
  }
}

/** Before a test uses one of the tables. */
export function giveToTest(path: string, isInTransaction: boolean): void {
  if (withTest.has(path)) return;
  withTest.add(path);
  // In a transaction no other connection can change it.
  if (!isInTransaction) turnFile(path, "paths");
}

/** Before the Rust program starts, or gets a question. */
export function giveToRust(): void {
  noteStart();
  for (const path of withTest) turnFile(path, "numbers");
  withTest.clear();
}
