import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import {
  loadBindingIndexContext,
  rebuildBindings,
} from "./application/bindings-engine";
import { resolveCalls } from "./application/call-resolver";
import {
  persistTypeHeritageResolution,
  resolveTypeHeritage,
} from "./application/heritage-resolver";
import { createExternalImportCheck } from "./application/resolution-coverage";
import { runCodemapIndex } from "./application/run-index";
import { resolveCodemapConfig } from "./config";
import { NEAREST_TSCONFIG } from "./constants";
import { createBaseIndexes, createTables } from "./db";
import type { CodemapDatabase } from "./db";
import { configureResolver } from "./resolver";
import { initCodemap } from "./runtime";
import { openCodemapDatabase } from "./sqlite-db";
import { installCodemapTestTeardown } from "./test-helpers/runtime-reset";
import { tempDirs } from "./test-helpers/temp-dirs";

const TESTS = join(import.meta.dir, "../rust/crates/codemap_names/tests");
const CASES = join(TESTS, "cases");
const ANSWERS = readFileSync(join(TESTS, "answers.sql"), "utf8");
const CLEAR = readFileSync(join(TESTS, "clear.sql"), "utf8");

type Value = string | number | null;

interface Table {
  columns: string[];
  rows: Value[][];
}

interface Case {
  files?: Record<string, string>;
  libraries: [file: string, source: string][];
  tables: Record<string, Table>;
  answers: string[];
}

const UNREAD_COLUMNS_OF_TABLES: Record<string, readonly string[]> = {
  files: [
    "content_hash",
    "size",
    "line_count",
    "language",
    "last_modified",
    "indexed_at",
  ],
  symbols: [
    "doc_comment",
    "visibility",
    "complexity",
    "cognitive_complexity",
    "param_count",
    "nesting_depth",
    "return_type",
    "is_async",
    "is_generator",
    "body_hash",
    "object_path",
  ],
  scopes: ["line_end"],
  imports: ["line_end"],
  import_specifiers: [
    "line",
    "column_start",
    "column_end",
    "imported_line",
    "imported_column",
    "specifier_column_start",
    "specifier_column_end",
  ],
  exports: [
    "kind",
    "is_default",
    "line_start",
    "line_end",
    "column_start",
    "column_end",
    "statement_line_start",
    "is_type_only",
  ],
  dynamic_imports: [
    "column_start",
    "in_async_fn",
    "scope_local_id",
    "returned_to",
    "type_taken",
  ],
  test_suites: [],
  references: [
    "column_end",
    "is_optional_member",
    "is_shorthand",
    "taken_members",
  ],
  type_heritage: ["type_args"],
  calls: [
    "caller_name",
    "caller_scope",
    "args_count",
    "is_constructor_call",
    "is_optional_chain",
    "is_optional_member",
    "caller_symbol_id",
  ],
};

installCodemapTestTeardown();
const makeFolder = tempDirs();
let db: CodemapDatabase | undefined;
afterEach(() => {
  db?.close();
  db = undefined;
});

const read = (name: string): Case =>
  JSON.parse(readFileSync(join(CASES, name), "utf8"));

async function indexFiles(files: Record<string, string>) {
  const root = realpathSync(makeFolder("codemap-names-case-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  initCodemap(resolveCodemapConfig(root, {}));
  configureResolver(root, NEAREST_TSCONFIG);
  const index = openCodemapDatabase(":memory:");
  await runCodemapIndex(index, { mode: "full", quiet: true });
  return index;
}

function loadRowsWithUnreadDefaults(
  index: CodemapDatabase,
  tables: Case["tables"],
): void {
  createTables(index);
  for (const [table, { columns, rows }] of Object.entries(tables)) {
    const missing = index
      .query<{ name: string; type: string }>(
        `SELECT name, type FROM pragma_table_info(?)
         WHERE "notnull" = 1 AND dflt_value IS NULL AND pk = 0`,
      )
      .all(table)
      .filter(({ name }) => !columns.includes(name));
    const names = [...columns, ...missing.map(({ name }) => name)];
    const values = missing.map(({ type }) => (type === "TEXT" ? "" : 0));
    for (const row of rows) {
      index.run(
        `INSERT INTO "${table}" (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`,
        [...row, ...values],
      );
    }
  }
}

function link(index: CodemapDatabase): void {
  const context = loadBindingIndexContext(index);
  rebuildBindings(index, context);
  persistTypeHeritageResolution(index, resolveTypeHeritage(index));
  resolveCalls(index, { wholeIndex: context });
}

const readAnswers = (index: CodemapDatabase): string[] =>
  index
    .query<{ text: string }>(ANSWERS)
    .all()
    .map(({ text }) => text);

function clear(index: CodemapDatabase): void {
  for (const sql of CLEAR.split(/;\s*$/m)) if (sql.trim()) index.run(sql);
}

function readTables(index: CodemapDatabase): Case["tables"] {
  const tables: Case["tables"] = {};
  for (const [table, unread] of Object.entries(UNREAD_COLUMNS_OF_TABLES)) {
    const rows = index
      .query<Record<string, Value>>(`SELECT * FROM "${table}"`)
      .all();
    const defaults = new Map(
      index
        .query<{ name: string; dflt_value: string | null }>(
          "SELECT name, dflt_value FROM pragma_table_info(?)",
        )
        .all(table)
        .map(({ name, dflt_value }) => [
          name,
          dflt_value === null ? null : Number(dflt_value),
        ]),
    );
    const columns = Object.keys(rows[0] ?? {}).filter(
      (column) =>
        !unread.includes(column) &&
        rows.some((row) => row[column] !== defaults.get(column)),
    );
    if (rows.length === 0) continue;
    tables[table] = {
      columns,
      rows: rows.map((row) => columns.map((column) => row[column]!)),
    };
  }
  return tables;
}

function readLibraries(index: CodemapDatabase): Case["libraries"] {
  const isLibrary = createExternalImportCheck();
  return index
    .query<{ file_path: string; source: string }>(
      `SELECT file_path, source FROM imports
       UNION SELECT file_path, source FROM import_specifiers`,
    )
    .all()
    .filter((row) => isLibrary({ ...row, resolved_path: null }))
    .map(({ file_path, source }) => [file_path, source]);
}

function formatWithOneRowPerLine({
  files,
  libraries,
  tables,
  answers,
}: Case): string {
  const list = (items: readonly unknown[]): string =>
    `[${items.map((item) => `\n${JSON.stringify(item)}`).join(",")}]`;
  const parts = Object.entries(tables).map(
    ([table, { columns, rows }]) =>
      `"${table}": {"columns": ${JSON.stringify(columns)}, "rows": ${list(rows)}}`,
  );
  return `{
${files === undefined ? "" : `"files": ${JSON.stringify(files, null, 2)},\n`}"libraries": ${list(libraries)},
"tables": {
${parts.join(",\n")}
},
"answers": ${list(answers)}
}
`;
}

describe("the Rust version has to find the same names and calls", () => {
  test.each(readdirSync(CASES))("%s", async (name) => {
    const stored = read(name);
    let answers: string[];
    if (stored.files === undefined) {
      db = openCodemapDatabase(":memory:");
      loadRowsWithUnreadDefaults(db, stored.tables);
      createBaseIndexes(db);
      link(db);
      answers = readAnswers(db);
    } else {
      db = await indexFiles(stored.files);
      answers = readAnswers(db);
    }
    const libraries = readLibraries(db);
    clear(db);
    const now: Case = {
      ...(stored.files && { files: stored.files }),
      libraries,
      tables: readTables(db),
      answers,
    };
    if (process.env["UPDATE_CASES"]) {
      writeFileSync(join(CASES, name), formatWithOneRowPerLine(now));
    }
    expect(now).toEqual(read(name));
  });
});
