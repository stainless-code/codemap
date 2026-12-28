import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { createCodemap } from "../src/api.ts";
import {
  closeDb,
  FILE_MENTIONS_DDL,
  HITS_DDL,
  MODULE_OBJECT_USES_DDL,
  openDb,
} from "../src/db.ts";
import { isolatedMinimalFixture } from "../src/test-helpers/minimal-fixture.ts";
import { resolveGoldenQuery } from "./query-golden/resolve-golden-query.ts";

const SCENARIOS = join(import.meta.dir, "../fixtures/golden/scenarios.json");
const POSITION = /(_id|_line|_column|_start|_end|^line_number)$/;
const SOME_NAMES = "name < 'm'";

let db;
let measures;
let someNames;
afterAll(() => closeDb(db));
const root = isolatedMinimalFixture();

function numbersThatCanBeMissing() {
  const columns = db
    .query(
      `SELECT t.name AS "table", c.name AS "column"
       FROM sqlite_master t JOIN pragma_table_info(t.name) c
       WHERE t.type = 'table' AND c."notnull" = 0 AND c.pk = 0
         AND c.type IN ('INTEGER', 'REAL')`,
    )
    .all()
    .filter(({ column }) => !POSITION.test(column))
    .map(({ table, column }) => ({
      name: `${table}.${column}`,
      fill: (value) => `UPDATE ${table} SET ${column} = ${value}`,
      remove: `UPDATE ${table} SET ${column} = NULL`,
      hasNames: table === "symbols",
    }));
  const rowsFromOutside = [
    {
      name: "coverage",
      fill: (value) =>
        `INSERT OR REPLACE INTO coverage
         SELECT file_path, name, line_start, ${value}, ${value}, 100 FROM symbols`,
      remove: "DELETE FROM coverage",
      hasNames: true,
    },
    {
      name: "file_churn",
      fill: (value) =>
        `INSERT OR REPLACE INTO file_churn (file_path, commit_count, weighted_commits, lines_added, lines_removed, computed_at, source)
         SELECT path, ${value}, ${value}, ${value}, ${value}, '', 'config' FROM files`,
      remove: "DELETE FROM file_churn",
      hasNames: false,
    },
  ];
  return [...columns, ...rowsFromOutside];
}

function answerAfter(changes, { sql, bindValues }) {
  db.run("BEGIN");
  try {
    for (const change of changes) db.run(change);
    return db.query(sql).all(...bindValues);
  } finally {
    db.run("ROLLBACK");
  }
}

const texts = (row) =>
  JSON.stringify(Object.values(row).filter((v) => typeof v === "string"));

function rowsWithFilledInValues({ fill, remove, hasNames }, query) {
  const zero = answerAfter([fill(0)], query);
  const some = answerAfter([fill(37)], query);
  if (Bun.deepEquals(zero, some)) return [];

  const columns = Object.keys(zero[0] ?? some[0]);
  const someByTexts = new Map(some.map((row) => [texts(row), row]));
  const depending = columns.filter((column) =>
    zero.some((row) => {
      const other = someByTexts.get(texts(row));
      return other !== undefined && other[column] !== row[column];
    }),
  );
  const known = columns.filter((column) =>
    [...zero, ...some].some((row) => row[column] !== null),
  );
  const isAlwaysThere = (row) =>
    [zero, some].every((rows) => rows.some((r) => Bun.deepEquals(r, row)));

  const missingEverywhere = answerAfter([fill(37), remove], query);
  const missingForSome = hasNames
    ? answerAfter([fill(37), `${remove} WHERE ${SOME_NAMES}`], query).filter(
        (row) =>
          Object.entries(row).some(
            ([column, value]) =>
              column !== "parent_name" && someNames.has(value),
          ),
      )
    : [];
  return [...missingEverywhere, ...missingForSome].filter(
    (row) =>
      depending.some((column) => row[column] !== null) ||
      (!known.some((column) => row[column] === null) && !isAlwaysThere(row)),
  );
}

beforeAll(async () => {
  const codemap = await createCodemap({ root });
  await codemap.index({ mode: "full", quiet: true });
  db = openDb();
  db.run(HITS_DDL);
  db.run(FILE_MENTIONS_DDL);
  db.run(MODULE_OBJECT_USES_DDL);
  db.run("INSERT INTO hits VALUES ('a.ts', 1, 0, 'x', 'code', NULL, NULL)");
  measures = numbersThatCanBeMissing();
  someNames = new Set(
    db
      .query(`SELECT name FROM symbols WHERE ${SOME_NAMES}`)
      .all()
      .map(({ name }) => name),
  );
});

describe("a value that was not measured", () => {
  const recipes = JSON.parse(readFileSync(SCENARIOS, "utf8")).scenarios.filter(
    ({ recipe }) => recipe !== undefined,
  );

  it.each(recipes.map((scenario) => [scenario.id, scenario]))(
    "is no number in %s",
    (_id, scenario) => {
      const query = resolveGoldenQuery(scenario);
      for (const measure of measures) {
        expect({
          [measure.name]: rowsWithFilledInValues(measure, query),
        }).toEqual({
          [measure.name]: [],
        });
      }
    },
  );

  const joined = `FROM symbols s LEFT JOIN coverage c
    ON c.file_path = s.file_path AND c.name = s.name AND c.line_start = s.line_start`;
  it.each([
    [
      "a 0 in a column",
      `SELECT s.name, COALESCE(c.coverage_pct, 0) AS pct ${joined}`,
    ],
    [
      "a 0 in a filter",
      `SELECT s.name ${joined} WHERE COALESCE(c.coverage_pct, 0) = 0`,
    ],
    [
      "a 0 for a function that the report leaves out",
      `SELECT s.name, COALESCE(c.coverage_pct, 0) AS pct ${joined}
       WHERE s.file_path IN (SELECT file_path FROM coverage)`,
    ],
    [
      "an estimate",
      `SELECT s.name, COALESCE(c.coverage_pct, 85) AS pct ${joined}`,
    ],
    [
      "a score next to a null",
      `SELECT s.name, c.coverage_pct, 100 - COALESCE(c.coverage_pct, 0) AS score ${joined}`,
    ],
  ])("is found as %s", (_case, sql) => {
    const coverage = measures.find(({ name }) => name === "coverage");
    expect(
      rowsWithFilledInValues(coverage, { sql, bindValues: [] }),
    ).not.toEqual([]);
  });

  it("is found in a column of the index", () => {
    const complexity = measures.find(
      ({ name }) => name === "symbols.complexity",
    );
    const sql =
      "SELECT name, COALESCE(complexity, 1) AS complexity FROM symbols";
    expect(
      rowsWithFilledInValues(complexity, { sql, bindValues: [] }),
    ).not.toEqual([]);
  });
});
