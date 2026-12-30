#!/usr/bin/env bun
import { openCodemapDatabase } from "../../src/sqlite-db";
import { indexRows } from "../../src/test-helpers/index-rows";

const USAGE = `usage: bun rust/tasks/compare.ts <expected.db> <actual.db> [table...]

Compares two indexes row by row, ids and times aside. Without tables: all of
them. Exit code 1 if a row differs.`;

const SHOWN = 3;
const [expectedPath, actualPath, ...wanted] = process.argv.slice(2);
if (expectedPath === undefined || actualPath === undefined) {
  console.error(USAGE);
  process.exit(2);
}

function rowsOf(path: string): Record<string, string[]> {
  const db = openCodemapDatabase(path, true);
  try {
    return indexRows(db);
  } finally {
    db.close();
  }
}

function missingIn(rows: readonly string[], others: readonly string[]) {
  const counts = new Map<string, number>();
  for (const row of others) counts.set(row, (counts.get(row) ?? 0) + 1);
  return rows.filter((row) => {
    const count = counts.get(row) ?? 0;
    if (count > 0) counts.set(row, count - 1);
    return count === 0;
  });
}

const expected = rowsOf(expectedPath);
const actual = rowsOf(actualPath);
const tables =
  wanted.length > 0
    ? wanted
    : [...new Set([...Object.keys(expected), ...Object.keys(actual)])];

let different = 0;
let same = 0;
for (const table of tables) {
  const should = expected[table] ?? [];
  const is = actual[table] ?? [];
  const missing = missingIn(should, is);
  const extra = missingIn(is, should);
  if (missing.length + extra.length === 0) {
    same += should.length;
    continue;
  }
  different++;
  console.log(
    `${table}: ${should.length} rows, ${missing.length} missing, ${extra.length} extra`,
  );
  for (const row of missing.slice(0, SHOWN)) console.log(`  - ${row}`);
  for (const row of extra.slice(0, SHOWN)) console.log(`  + ${row}`);
}
console.log(
  `${tables.length - different} of ${tables.length} tables are the same (${same} rows)`,
);
process.exit(different > 0 ? 1 : 0);
