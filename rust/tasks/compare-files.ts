#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";

import { compareRows, plain, typescriptRows } from "./plain-rows";
import type { PlainRows } from "./plain-rows";

const USAGE = `usage: bun rust/tasks/compare-files.ts <folder> [list]

Reads each file with both versions and compares what they find, row by row. What
the Rust version does better on purpose, see wanted.ts, is only counted.
Without a list of paths: all files that Git knows in the folder. First run
\`just fast\`. Exit code 1 if a row differs.`;

const EXTRACT =
  process.env["EXTRACT"] ?? join(import.meta.dir, "../target/fast/extract");
const EXTENSION = /\.(?:[cm]?[jt]s|[jt]sx|css|vue|svelte|astro|mdx)$/i;
const SHOWN = Number(process.env["SHOWN"] ?? 3);

const AT_ONCE = Math.min(4, Math.ceil(availableParallelism() / 2));

interface Result {
  files: number;
  /** The TypeScript version throws, so there is nothing to compare with. */
  unreadable: string[];
  rows: number;
  wanted: [name: string, count: number][];
  differences: { path: string; table: string; text: string }[];
}

function compare(root: string, paths: string[]): Result {
  const result: Result = {
    files: 0,
    unreadable: [],
    rows: 0,
    wanted: [],
    differences: [],
  };
  const wanted = new Map<string, number>();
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
    const { path: _, ...rust } = plain(JSON.parse(lines[i]) as object);
    let typescript: PlainRows;
    try {
      typescript = typescriptRows(path, readFileSync(join(root, path), "utf8"));
    } catch (error) {
      result.unreadable.push(`${path}: ${String(error)}`);
      continue;
    }
    result.files++;
    const { rows, findings, differences } = compareRows(
      typescript,
      rust,
      "projects",
    );
    result.rows += rows;
    result.differences.push(...differences.map((one) => ({ path, ...one })));
    for (const [name, count] of findings.wanted) {
      wanted.set(name, (wanted.get(name) ?? 0) + count);
    }
  }
  result.wanted = [...wanted];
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

const parts = Math.min(AT_ONCE, Math.ceil(paths.length / 50));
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
const wanted = Map.groupBy(
  results.flatMap((result) => result.wanted),
  ([name]) => name,
);
for (const [name, counts] of wanted) {
  const count = counts.reduce((sum, [, one]) => sum + one, 0);
  console.log(`wanted: ${count} rows, ${name}`);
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
