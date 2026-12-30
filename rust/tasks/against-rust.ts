import * as sqlite from "bun:sqlite";
import { mock } from "bun:test";
import * as childProcess from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";

import { noteEachTest, noteStart } from "./note-start";
import { useServersOf } from "./servers-in-rust";

const ENTRY = resolve(import.meta.dirname, "../../src/index.ts");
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

type Command = readonly string[];

/** A version manager can have two names for one Bun. */
const isBun = (path: string): boolean =>
  existsSync(path) && realpathSync(path) === realpathSync(process.execPath);

/** Another program, such as `sandbox-exec`, may stand before codemap. */
function toRust(command: Command): string[] {
  const at = command.indexOf(ENTRY) - 1;
  if (at < 0 || !isBun(command[at]!)) return [...command];
  noteStart();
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

/**
 * Bun takes the SQLite of macOS. That one leaves the files `-wal` and `-shm`
 * beside an index, and can't open one without them if it may only read.
 */
class Database extends sqlite.Database {
  constructor(...args: ConstructorParameters<typeof sqlite.Database>) {
    const [path, options] = args;
    const mayOnlyRead = typeof options === "object" && options.readonly;
    if (mayOnlyRead && path !== undefined && existsSync(path)) {
      const db = new sqlite.Database(path);
      db.query("SELECT 1 FROM sqlite_schema").get();
      db.close();
    }
    super(...args);
  }
}
if (process.platform === "darwin") {
  // `require` gets the default export, and looks for the others in it.
  Object.assign(Database, { ...sqlite, Database, default: Database });
  mock.module("bun:sqlite", () => ({ ...sqlite, Database, default: Database }));
}
