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
} from "./db";
import type { CodemapDatabase } from "./db";

const SCHEMA = join(import.meta.dir, "../rust/crates/codemap_db/src/schema");

const ONLY_IN_RUST: Record<string, [typescript: string, rust: string]> = {
  "tables.sql": ["'catch','namespace'", "'catch','namespace','block'"],
  "version.txt": ["54", "55"],
};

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
  ["query/hits.sql", HITS_DDL],
  ["query/file_mentions.sql", FILE_MENTIONS_DDL],
  ["query/module_object_uses.sql", MODULE_OBJECT_USES_DDL],
])("the Rust version compiles in the same %s", (name, typescript) => {
  const path = join(SCHEMA, name);
  const [part, own] = ONLY_IN_RUST[name] ?? ["", ""];
  expect(typescript.split(part).length).toBeGreaterThan(1);
  const text = typescript.replace(part, own);
  if (process.env["UPDATE_CASES"]) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  expect(readFileSync(path, "utf8")).toBe(text);
});
