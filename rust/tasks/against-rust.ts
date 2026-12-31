import * as sqlite from "bun:sqlite";
import { mock } from "bun:test";
import * as childProcess from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";

import {
  DEFAULT_EXCLUDE_DIR_NAMES,
  DEFAULT_INCLUDE_PATTERNS,
} from "../../src/config";
import { SCHEMA_VERSION } from "../../src/db";
import * as hash from "../../src/hash";
import { noteEachTest } from "./note-start";
import { giveToRust, giveToTest, PlainDatabase } from "./one-index";
import { useServersOf } from "./servers-in-rust";

const ENTRIES = ["index.ts", "cli-entry.ts"].map((name) =>
  resolve(import.meta.dirname, "../../src", name),
);
const program = resolve(
  process.env["CODEMAP_PROGRAM"] ??
    resolve(import.meta.dirname, "../target/fast/codemap"),
);

const CODEMAP_VERSION = childProcess
  .execFileSync(program, ["version"], { encoding: "utf8" })
  .trim();
mock.module("../../src/version", () => ({ CODEMAP_VERSION }));
useServersOf(program, CODEMAP_VERSION);
// For the few tests that expect something else of this version.
process.env["CODEMAP_IN_RUST"] = "1";
noteEachTest();

/**
 * Rust reads Python and Go too, so an index of the TypeScript version would be an old
 * one for it.
 */
function asInRust(settings: string): string {
  const [version, include, exclude, ...rest] = JSON.parse(settings) as [
    number,
    string[],
    string[],
    ...unknown[],
  ];
  if (include.join() === DEFAULT_INCLUDE_PATTERNS.join())
    include.push("**/*.{py,pyi}", "**/*.go", "!**/vendor/*/**/*.go");
  if (exclude.join() === [...DEFAULT_EXCLUDE_DIR_NAMES].sort().join())
    exclude.push(
      "__pycache__",
      ".venv",
      "venv",
      "site-packages",
      ".tox",
      ".mypy_cache",
    );
  const languages = ["python", "go"];
  return JSON.stringify([version, include, exclude.sort(), ...rest, languages]);
}
const { hashContent } = hash;
const isOfSettings = (text: string): boolean =>
  text.startsWith(`[${SCHEMA_VERSION},[`);
mock.module("../../src/hash", () => ({
  ...hash,
  hashContent: (text: string) =>
    hashContent(isOfSettings(text) ? asInRust(text) : text),
}));

type Command = readonly string[];

/** A version manager can have two names for one Bun. */
const isBun = (path: string): boolean =>
  existsSync(path) && realpathSync(path) === realpathSync(process.execPath);

/** Another program, such as `sandbox-exec`, may stand before codemap. */
function toRust(command: Command): string[] {
  const at = command.findIndex((part) => ENTRIES.includes(part)) - 1;
  if (at < 0 || !isBun(command[at]!)) return [...command];
  giveToRust();
  return command.toSpliced(at, 2, program);
}

type WithFile = (file: string, ...rest: unknown[]) => unknown;

function withRust(start: WithFile): WithFile {
  return (file, ...rest) => {
    const args = Array.isArray(rest[0]) ? (rest.shift() as string[]) : [];
    const [first, ...others] = toRust([file, ...args]);
    return start(first!, others, ...rest);
  };
}

const { spawn, spawnSync, execFile, execFileSync } = childProcess;
const patched = {
  ...childProcess,
  spawn: withRust(spawn as WithFile),
  spawnSync: withRust(spawnSync as WithFile),
  execFile: withRust(execFile as WithFile),
  execFileSync: withRust(execFileSync as WithFile),
};
mock.module("node:child_process", () => ({ ...patched, default: patched }));

type Start = (first: Command | { cmd: Command }, options?: unknown) => unknown;

for (const name of ["spawn", "spawnSync"] as const) {
  const start = Bun[name].bind(Bun) as Start;
  const redirected: Start = (first, options) =>
    "cmd" in first
      ? start({ ...first, cmd: toRust(first.cmd) })
      : start(toRust(first), options);
  Object.defineProperty(Bun, name, { value: redirected });
}

/** Who lists the tables may ask each of them. */
const NAMES_NUMBERED = /\bcalls\b|"references"|\bsqlite_master\b/;

/**
 * Bun takes the SQLite of macOS. That one leaves the files `-wal` and `-shm`
 * beside an index, and can't open one without them if it may only read.
 */
class Database extends sqlite.Database {
  readonly #path: string | undefined;

  constructor(...args: ConstructorParameters<typeof sqlite.Database>) {
    const [path, options] = args;
    const isFile = path !== undefined && existsSync(path);
    const mayOnlyRead = typeof options === "object" && options.readonly;
    if (mayOnlyRead && isFile && process.platform === "darwin") {
      const db = new PlainDatabase(path);
      db.query("SELECT 1 FROM sqlite_schema").get();
      db.close();
    }
    super(...args);
    this.#path = path;
  }

  /** The Rust program may have had the index since the test opened it. */
  #turn(sql: string): void {
    if (this.#path === undefined || !NAMES_NUMBERED.test(sql)) return;
    giveToTest(this.#path, this.inTransaction);
  }

  override transaction(...args: Parameters<sqlite.Database["transaction"]>) {
    if (this.#path !== undefined) giveToTest(this.#path, this.inTransaction);
    return super.transaction(...args) as never;
  }

  override run(...args: Parameters<sqlite.Database["run"]>) {
    this.#turn(args[0]);
    return super.run(...args);
  }

  // The types of Bun leave no room for the types of the rows here.
  override query(sql: string): never {
    this.#turn(sql);
    return super.query(sql) as never;
  }

  override prepare(sql: string, ...rest: never[]): never {
    this.#turn(sql);
    return super.prepare(sql, ...rest) as never;
  }
}
// `require` gets the default export, and looks for the others in it.
Object.assign(Database, { ...sqlite, Database, default: Database });
mock.module("bun:sqlite", () => ({ ...sqlite, Database, default: Database }));
