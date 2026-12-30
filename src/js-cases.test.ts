import { expect, test } from "bun:test";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { typescriptRows } from "../rust/tasks/plain-rows";

const CASES = join(import.meta.dir, "../rust/crates/codemap_js/tests/cases");

interface Case {
  path: string;
  source: string;
  rows?: object;
}

const linesOf = (file: string) =>
  readFileSync(join(CASES, file), "utf8").trimEnd().split("\n");

const FILES = readdirSync(CASES).filter((name) => name.endsWith(".jsonl"));

if (process.env["UPDATE_CASES"]) {
  for (const file of FILES) {
    const lines = linesOf(file).map((line) => {
      const { path, source } = JSON.parse(line) as Case;
      return JSON.stringify({
        path,
        source,
        rows: typescriptRows(path, source),
      });
    });
    writeFileSync(join(CASES, file), `${lines.join("\n")}\n`);
  }
}

test.each(FILES)("the Rust version has to read %s the same", (file) => {
  for (const line of linesOf(file)) {
    const { path, source, rows } = JSON.parse(line) as Case;
    expect({ source, rows: typescriptRows(path, source) }).toEqual({
      source,
      rows: rows as never,
    });
  }
});
