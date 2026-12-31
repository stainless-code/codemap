import { afterAll, mock } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import * as engine from "../../src/application/index-engine";
import * as coverage from "../../src/application/resolution-coverage";
import * as run from "../../src/application/run-index";
import type { RunIndexOptions } from "../../src/application/run-index";
import type { IndexResult } from "../../src/application/types";
import * as runtime from "../../src/runtime";
import type { CodemapDatabase } from "../../src/sqlite-db";
import { FILE_NUMBERS, NUMBERED, withNumbers, withPaths } from "./file-numbers";
import { noteStart } from "./note-start";
import { settingsOf } from "./servers-in-rust";

/**
 * Tests that call `runCodemapIndex` and read the rows get those of the Rust
 * program. It writes an index of its own, and the rows go into the open one.
 */
const program = resolve(
  process.env["CODEMAP_RUST"] ?? "rust/target/fast/codemap",
);
const folder = mkdtempSync(join(tmpdir(), "codemap-index-in-rust-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const { runCodemapIndex } = run;

/** Where the index of Rust is, by the file of the one in the test. */
const states = new Map<unknown, string>();

function stateFor(db: CodemapDatabase): string {
  const file = db
    .query<{ file: string }>("SELECT file FROM pragma_database_list")
    .get()?.file;
  const key = file || db;
  const state = states.get(key) ?? join(folder, `${states.size}`);
  states.set(key, state);
  mkdirSync(state, { recursive: true });
  return state;
}

type Side = "main" | "rust";

function columnsOf(db: CodemapDatabase, table: string, side: Side): string {
  if (!NUMBERED.includes(table)) return "*";
  const other: Record<string, string> = {
    file_path: "(SELECT id FROM rust.file_numbers WHERE path = t.file_path)",
    file: "(SELECT path FROM rust.file_numbers WHERE id = t.file)",
  };
  return db
    .query<{ name: string }>("SELECT name FROM pragma_table_info(?, ?)")
    .all(table, side)
    .map(({ name }) => other[name] ?? name)
    .join(", ");
}

/**
 * All tables with their rows, so that the other side has what a test changed.
 * Each side gets `calls` and `references` as its version has them.
 */
function copy(db: CodemapDatabase, from: Side, to: Side): void {
  const inSchema = (side: Side) =>
    db
      .query<{ type: string; name: string; sql: string }>(
        `SELECT type, name, sql FROM ${side}.sqlite_schema
         WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
         ORDER BY type != 'table', name != 'files'`,
      )
      .all();
  for (const { type, name } of inSchema(to))
    if (type === "table" || type === "view")
      db.run(`DROP ${type} ${to}."${name}"`);
  const isToRust = to === "rust";
  for (const { type, name, sql } of inSchema(from)) {
    if (["file_numbers", "number_file"].includes(name)) continue;
    const made = isToRust ? withNumbers(sql) : withPaths(sql);
    db.run(made.replace(/^CREATE (?:UNIQUE )?\w+ /, `$&${to}.`));
    if (type === "table")
      db.run(
        `INSERT INTO ${to}."${name}" SELECT ${columnsOf(db, name, from)} FROM ${from}."${name}" t`,
      );
    if (isToRust && name === "files") {
      db.run(
        FILE_NUMBERS.replaceAll(/EXISTS (?=\w+ (?:\(|AFTER))/g, "$&rust."),
      );
      db.run(
        "INSERT INTO rust.file_numbers (path) SELECT path FROM main.files",
      );
    }
  }
}

function withIndexOfRust(
  db: CodemapDatabase,
  file: string,
  work: () => void,
): void {
  db.run("PRAGMA foreign_keys = OFF");
  db.run("ATTACH ? AS rust", [file]);
  try {
    db.transaction(work)();
  } finally {
    db.run("DETACH rust");
    db.run("PRAGMA foreign_keys = ON");
  }
}

async function indexInRust(
  db: CodemapDatabase,
  options: RunIndexOptions = {},
  ...context: unknown[]
): Promise<IndexResult> {
  // The index of another commit is a part of `gate`, not of what is tested.
  if (context[0] !== undefined)
    return Reflect.apply(runCodemapIndex, run, [db, options, ...context]);

  noteStart();
  const root = runtime.getProjectRoot();
  const state = stateFor(db);
  const index = join(state, "index.db");
  if (db.query("SELECT 1 FROM main.sqlite_schema").get() !== undefined)
    withIndexOfRust(db, index, () => copy(db, "main", "rust"));
  const args = ["--root", root, "--state-dir", state];
  const given = settingsOf(root);
  if (given !== undefined) {
    const file = join(folder, "settings.json");
    // It would lead out of the state folder.
    const { databasePath: _, ...rest } = JSON.parse(given);
    writeFileSync(file, JSON.stringify(rest));
    args.push("--config", file);
  }
  if (options.mode === "full") args.push("--full");
  if (options.mode === "files" && options.files?.length)
    args.push("--files", ...options.files);

  const { status, stdout, stderr } = spawnSync(program, args, {
    encoding: "utf8",
  });
  if (options.quiet !== true) {
    for (const line of stdout.trimEnd().split("\n")) console.log(line);
    for (const line of stderr.trimEnd().split("\n")) console.error(line);
  }
  if (status !== 0) throw new Error(stderr.trim());
  withIndexOfRust(db, index, () => copy(db, "rust", "main"));

  const isFull = stdout.includes("(full rebuild)");
  const said = /(\d+) files indexed, (\d+) unchanged, (\d+)ms/.exec(stdout);
  const [indexed, skipped, elapsedMs] = (said ?? []).slice(1).map(Number);
  return {
    mode: isFull ? "full" : (options.mode ?? "incremental"),
    indexed: indexed ?? 0,
    skipped: skipped ?? 0,
    elapsedMs: elapsedMs ?? 0,
    stats: engine.fetchTableStats(db),
    resolution_coverage: coverage.readResolutionCoverage(
      db,
      runtime.getCodemapConfig(),
    ),
    ...(indexed ? {} : { idle: true }),
  };
}

mock.module("../../src/application/run-index", () => ({
  ...run,
  runCodemapIndex: indexInRust,
}));
