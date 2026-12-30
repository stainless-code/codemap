import { expect, test } from "bun:test";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { createExternalImportCheck } from "./application/resolution-coverage";
import { runCodemapIndex } from "./application/run-index";
import { resolveCodemapConfig } from "./config";
import type { CodemapDatabase } from "./db";
import { configureResolver } from "./resolver";
import { initCodemap } from "./runtime";
import { openCodemapDatabase } from "./sqlite-db";
import { installCodemapTestTeardown } from "./test-helpers/runtime-reset";
import { tempDirs } from "./test-helpers/temp-dirs";
import { canCreateSymlinks } from "./test/symlink-capable";

const TESTS = join(import.meta.dir, "../rust/crates/codemap_modules/tests");
const CASES = join(TESTS, "cases");

type Rows = Record<string, unknown[][]>;

interface Case {
  /** Path and text of each file. */
  files: Record<string, string>;
  /** Path and target, both in the project. */
  links?: Record<string, string>;
  /** Without it: the nearest one of each file. */
  tsconfigPath?: string | null;
  /** File and name of the imports that belong to a library. */
  libraries?: string[][];
  rows?: Rows;
}

const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const TABLES: Record<string, string[]> = read(join(TESTS, "tables.json"));

installCodemapTestTeardown();
const makeFolder = tempDirs();

function writeProject({ files, links = {} }: Case): string {
  const root = realpathSync(makeFolder("codemap-module-cases-"));
  const place = (path: string): string => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    return join(root, path);
  };
  for (const [path, text] of Object.entries(files)) {
    writeFileSync(place(path), text);
  }
  for (const [path, target] of Object.entries(links)) {
    symlinkSync(join(root, target), place(path), "junction");
  }
  return root;
}

function readRows(db: CodemapDatabase): Rows {
  return Object.fromEntries(
    Object.entries(TABLES).map(([table, columns]) => {
      const list = columns.join(", ");
      const rows = db
        .query<Record<string, unknown>>(
          `SELECT ${list} FROM ${table} ORDER BY ${list}`,
        )
        .all();
      return [table, rows.map((row) => columns.map((name) => row[name]))];
    }),
  );
}

function readLibraries(
  rows: Rows,
  root: string,
  tsconfigPath: string | null,
): string[][] {
  const isLibrary = createExternalImportCheck({ root, tsconfigPath });
  const [file, source] = ["file_path", "source"].map((name) =>
    TABLES["imports"]!.indexOf(name),
  ) as [number, number];
  return rows["imports"]!.map((row) => [
    row[file] as string,
    row[source] as string,
  ]).filter(([file_path = "", source = ""]) =>
    isLibrary({ file_path, source, resolved_path: null }),
  );
}

/** One line for each row. */
function print({ rows = {}, libraries = [], ...input }: Case): string {
  const list = (items: readonly unknown[][], indent: string): string => {
    const lines = items.map((item) => `\n${indent}  ${JSON.stringify(item)}`);
    return `[${lines.join()}${lines.length > 0 ? `\n${indent}` : ""}]`;
  };
  const tables = Object.entries(rows).map(
    ([table, items]) =>
      `\n    ${JSON.stringify(table)}: ${list(items, "    ")}`,
  );
  const start = JSON.stringify(input, null, 2).slice(0, -2);
  return `${start},\n  "libraries": ${list(libraries, "  ")},\n  "rows": {${tables.join()}\n  }\n}\n`;
}

test.each(readdirSync(CASES))(
  "the Rust version has to link %s the same",
  async (name) => {
    const path = join(CASES, name);
    const input: Case = read(path);
    if (input.links !== undefined && !canCreateSymlinks()) return;
    const root = writeProject(input);
    const { tsconfigPath } = input;
    const config = resolveCodemapConfig(
      root,
      tsconfigPath === undefined ? {} : { tsconfigPath },
    );
    initCodemap(config);
    configureResolver(root, config.tsconfigPath);
    const db = openCodemapDatabase(":memory:");
    await runCodemapIndex(db, { mode: "full", quiet: true });
    const rows = readRows(db);
    db.close();
    const libraries = readLibraries(rows, root, config.tsconfigPath);
    if (process.env["UPDATE_CASES"]) {
      writeFileSync(path, print({ ...input, libraries, rows }));
    }
    const expected: Case = read(path);
    expect(rows).toEqual(expected.rows!);
    expect(libraries).toEqual(expected.libraries!);
  },
);
