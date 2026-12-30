import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  createBaseIndexes,
  createResolutionIndexes,
  createTables,
  SCHEMA_VERSION,
} from "./db";
import type { CodemapDatabase } from "./db";

const SCHEMA = join(import.meta.dir, "../rust/crates/codemap_db/src/schema");

function sqlOf(create: (db: CodemapDatabase) => void): string {
  const statements: string[] = [];
  create({
    run: (sql: string) => statements.push(sql),
  } as unknown as CodemapDatabase);
  return `${statements.join("\n").trim()}\n`;
}

test.each([
  ["tables.sql", sqlOf(createTables)],
  ["indexes.sql", sqlOf(createBaseIndexes)],
  ["link_indexes.sql", sqlOf(createResolutionIndexes)],
  ["version.txt", `${SCHEMA_VERSION}`],
])("the Rust version compiles in the same %s", (name, text) => {
  const path = join(SCHEMA, name);
  if (process.env["UPDATE_CASES"]) {
    mkdirSync(SCHEMA, { recursive: true });
    writeFileSync(path, text);
  }
  expect(readFileSync(path, "utf8")).toBe(text);
});
