import { expect, test } from "bun:test";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { compareRows, plain, typescriptRows } from "../rust/tasks/plain-rows";
import type { PlainRows } from "../rust/tasks/plain-rows";

const CASES = join(import.meta.dir, "../rust/crates/codemap_js/tests/cases");

interface Case {
  path: string;
  source: string;
  rows?: PlainRows;
  better?: PlainRows;
}

const linesOf = (file: string) =>
  readFileSync(join(CASES, file), "utf8").trimEnd().split("\n");

const FILES = readdirSync(CASES).filter((name) => name.endsWith(".jsonl"));

if (process.env["UPDATE_CASES"]) {
  for (const file of FILES) {
    const lines = linesOf(file).map((line) => {
      const { path, source, better } = JSON.parse(line) as Case;
      const rows = typescriptRows(path, source);
      return JSON.stringify({ path, source, rows, better });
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

test.each(FILES)("only what is better on purpose differs in %s", (file) => {
  for (const line of linesOf(file)) {
    const { source, rows = {}, better } = JSON.parse(line) as Case;
    if (better === undefined) continue;
    const { findings, differences } = compareRows(
      rows,
      plain({ ...rows, ...better }),
      "cases",
    );
    expect({ source, differences }).toEqual({ source, differences: [] });
    expect(findings.wanted.size).toBeGreaterThan(0);
  }
});
