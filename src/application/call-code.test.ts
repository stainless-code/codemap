import { afterEach, beforeEach, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createTables } from "../db";
import type { CodemapDatabase } from "../db";
import { hashContent } from "../hash";
import { openCodemapDatabase } from "../sqlite-db";
import { createCallReader } from "./call-code";

const FILE = "src/use.ts";
const CODE = "// first\nexport const one = () => store.save(1);\n";
const CALL = {
  file_path: FILE,
  line_start: 2,
  column_start: 31,
  callee_name: "store.save",
};
const INDEXED = new Date(1_700_000_000_000);

let folder: string;
let root: string;
let db: CodemapDatabase;

function write(path: string, text: string, time = INDEXED): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
  utimesSync(path, time, time);
}

const readCall = () => createCallReader(db, root, [FILE])(CALL);

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "codemap-call-code-"));
  root = join(folder, "project");
  write(join(root, FILE), CODE);
  db = openCodemapDatabase(":memory:");
  createTables(db);
  db.run(
    `INSERT INTO files (path, content_hash, size, line_count, language, last_modified, indexed_at)
     VALUES (?, ?, ?, 2, 'ts', ?, 0)`,
    [
      FILE,
      hashContent(CODE),
      statSync(join(root, FILE)).size,
      INDEXED.getTime(),
    ],
  );
});

afterEach(() => {
  db.close();
  rmSync(folder, { recursive: true, force: true });
});

const SHOWN = { code: "export const one = () => store.save(1);" };

it("shows the line of the call", () => {
  expect(readCall()).toEqual(SHOWN);
});

it("shows it when only the time of the file is new", () => {
  write(join(root, FILE), CODE, new Date());
  expect(readCall()).toEqual(SHOWN);
});

it("shows no line of a changed file, also with the same size and time", () => {
  const moved = "export const one = () => store.save(1);\n// first\n";
  expect(moved).toHaveLength(CODE.length);
  write(join(root, FILE), moved);
  expect(readCall()).toEqual({ leftOut: "changed" });

  write(join(root, FILE), `\n${CODE}`, new Date());
  expect(readCall()).toEqual({ leftOut: "changed" });
});

it("doesn't read outside of the project through a link", () => {
  const outside = join(folder, "outside");
  renameSync(join(root, "src"), outside);
  symlinkSync(outside, join(root, "src"));
  expect(readCall()).toEqual({ leftOut: "gone" });

  rmSync(join(root, "src"));
  mkdirSync(join(root, "src"));
  symlinkSync(join(outside, "use.ts"), join(root, FILE));
  expect(readCall()).toEqual({ leftOut: "gone" });
});
