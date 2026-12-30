#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";

import { getAdapterForExtension } from "../../src/adapters/builtin";
import type { ParsedFilePayload } from "../../src/adapters/types";

const USAGE = `usage: bun rust/tasks/compare-files.ts <folder> [list]

Reads each file with both versions and compares what they find, row by row.
Without a list of paths: all files that Git knows in the folder. First run
\`just fast\`. Exit code 1 if a row differs.`;

const EXTRACT =
  process.env["EXTRACT"] ?? join(import.meta.dir, "../target/fast/extract");
const EXTENSION = /\.(?:[cm]?[jt]s|[jt]sx|css|vue|svelte|astro|mdx)$/i;
const SHOWN = Number(process.env["SHOWN"] ?? 3);

type Row = Record<string, unknown>;
type Rows = Record<string, unknown>;

/** Columns that are filled in when a row is stored. */
const WHEN_MISSING: Record<string, Row> = {
  symbols: { is_async: 0, is_generator: 0 },
  imports: { kind: "import" },
  exports: { is_type_only: 0 },
  calls: {
    is_method_call: 0,
    is_constructor_call: 0,
    is_optional_chain: 0,
    is_optional_member: 0,
  },
};

/** Known only after all files were read, or the same for all rows of a file. */
const NOT_HERE = new Set([
  "file_path",
  "child_file_path",
  "resolved_path",
  "base_file_path",
  "base_symbol_id",
]);

const AS_JSON = new Set(["value_type", "receiver_type"]);

/** Lone halves of a surrogate pair become U+FFFD in SQLite. */
function normalize(value: unknown): unknown {
  if (typeof value === "string") return value.toWellFormed();
  return typeof value === "boolean" ? Number(value) : value;
}

function plainRow(row: Row, table: string): string {
  const fields: Row = {};
  for (const [key, value] of Object.entries({
    ...WHEN_MISSING[table],
    ...row,
  })) {
    if (value == null || NOT_HERE.has(key)) continue;
    if (typeof value === "object") {
      fields[key] = plainRow(value as Row, key);
    } else if (table === "typeMembers" && key === "name") {
      fields[key] = String(value).toWellFormed();
    } else {
      fields[key] = normalize(value);
    }
  }
  return JSON.stringify(
    Object.fromEntries(
      Object.entries(fields).sort(([a], [b]) => (a < b ? -1 : 1)),
    ),
  );
}

const TABLE_OF_CSS: Record<string, string> = {
  cssVariables: "variables",
  cssClasses: "classes",
  cssKeyframes: "keyframes",
  cssImports: "imports",
};

function typescriptRows(root: string, path: string): Rows {
  const absPath = join(root, path);
  const source = readFileSync(absPath, "utf8");
  const extension = path.slice(path.lastIndexOf(".")).toLowerCase();
  const { category: _, ...rows }: ParsedFilePayload = getAdapterForExtension(
    extension,
  )!.parse({ absPath, relPath: path, source, captureEditPositions: true });
  return Object.fromEntries(
    Object.entries(rows)
      .filter(([table]) => table !== "cssImportSources")
      .map(([table, value]) => [
        TABLE_OF_CSS[table] ?? table,
        Array.isArray(value) ? (value as object[]).map(asStored) : value,
      ]),
  );
}

/** Types of values are stored as JSON. */
const asStored = (row: object): Row =>
  Object.fromEntries(
    Object.entries(row).map(([key, value]) => [
      key,
      AS_JSON.has(key) && value != null ? JSON.stringify(value) : value,
    ]),
  );

interface Result {
  files: number;
  /** The TypeScript version throws, so there is nothing to compare with. */
  unreadable: string[];
  rows: number;
  differences: { path: string; table: string; text: string }[];
}

function differencesOf(path: string, table: string, a: unknown, b: unknown) {
  const should = Array.isArray(a) ? a : a == null ? [] : [a];
  const is = Array.isArray(b) ? b : b == null ? [] : [b];
  const plain = (row: unknown) =>
    typeof row === "object" && row !== null
      ? plainRow(row as Row, table)
      : String(normalize(row));
  for (let i = 0; i < Math.max(should.length, is.length); i++) {
    const [left, right] = [should[i], is[i]].map((row) =>
      row === undefined ? "nothing" : plain(row),
    );
    if (left !== right) {
      const counts = `${should.length} and ${is.length} rows, first at ${i}`;
      return [{ path, table, text: `${counts}\n  - ${left}\n  + ${right}` }];
    }
  }
  return [];
}

function compare(root: string, paths: string[]): Result {
  const result: Result = {
    files: 0,
    unreadable: [],
    rows: 0,
    differences: [],
  };
  const { stdout, stderr, status } = spawnSync(EXTRACT, [root], {
    input: paths.join("\n"),
    encoding: "utf8",
    maxBuffer: 2 ** 32,
  });
  const lines = stdout.trimEnd().split("\n");
  if (status !== 0 || lines.length !== paths.length) {
    const path = paths[lines.length - 1] ?? "";
    result.differences.push({ path, table: "(process)", text: stderr });
  }
  for (const [i, path] of paths.entries()) {
    if (!lines[i]) break;
    const rust = JSON.parse(lines[i]) as Rows;
    let typescript: Rows;
    try {
      typescript = typescriptRows(root, path);
    } catch (error) {
      result.unreadable.push(`${path}: ${String(error)}`);
      continue;
    }
    result.files++;
    const tables = new Set([...Object.keys(typescript), ...Object.keys(rust)]);
    tables.delete("path");
    for (const table of tables) {
      const should = typescript[table];
      result.rows += Array.isArray(should) ? should.length : 1;
      result.differences.push(
        ...differencesOf(path, table, should, rust[table]),
      );
    }
  }
  return result;
}

const [root, list, slice] = process.argv.slice(2);
if (root === undefined) {
  console.error(USAGE);
  process.exit(2);
}

function pathsOf(folder: string): string[] {
  const text =
    list === undefined || list === ""
      ? spawnSync("git", ["ls-files", "-z"], {
          cwd: folder,
          encoding: "utf8",
          maxBuffer: 2 ** 30,
        }).stdout.replaceAll("\0", "\n")
      : readFileSync(list, "utf8");
  return text.split("\n").filter((path) => EXTENSION.test(path));
}

const paths = pathsOf(root);
if (slice !== undefined) {
  const [at, of] = slice.split("/").map(Number) as [number, number];
  const mine = paths.filter((_, i) => i % of === at);
  console.log(JSON.stringify(compare(root, mine)));
  process.exit(0);
}

const parts = Math.min(
  Math.ceil(availableParallelism() / 2),
  Math.ceil(paths.length / 50),
);
const results = await Promise.all(
  Array.from({ length: parts }, async (_, at): Promise<Result> => {
    const part = Bun.spawn(
      [process.execPath, import.meta.path, root, list ?? "", `${at}/${parts}`],
      { stdout: "pipe", stderr: "inherit" },
    );
    return JSON.parse(await new Response(part.stdout).text()) as Result;
  }),
);

const total = (pick: (result: Result) => number) =>
  results.reduce((sum, result) => sum + pick(result), 0);
const differences = results.flatMap((result) => result.differences);
const byTable = Map.groupBy(differences, ({ table }) => table);
for (const [table, found] of byTable) {
  console.log(`${table}: differs in ${found.length} files`);
  for (const { path, text } of found.slice(0, SHOWN)) {
    console.log(`  ${path}: ${text.slice(0, 1500)}`);
  }
}
const unreadable = results.flatMap((result) => result.unreadable);
if (unreadable.length > 0) {
  console.log(`${unreadable.length} files make the TypeScript version throw:`);
  for (const text of unreadable.slice(0, SHOWN)) console.log(`  ${text}`);
}
console.log(
  `${total(({ files }) => files)} files, ${total(({ rows }) => rows)} rows, ${new Set(differences.map(({ path }) => path)).size} files differ`,
);
process.exit(differences.length > 0 ? 1 : 0);
