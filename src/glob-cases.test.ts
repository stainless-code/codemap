import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { globPaths } from "./glob-sync";

interface GlobCases {
  paths: string[];
  cases: { patterns: string[]; takes?: string[] }[];
}

const FILE = join(
  import.meta.dir,
  "../rust/crates/codemap_glob/tests/cases.json",
);
const all = JSON.parse(readFileSync(FILE, "utf8")) as GlobCases;

if (process.env["UPDATE_CASES"]) {
  for (const one of all.cases) {
    one.takes = globPaths(one.patterns, all.paths).toSorted();
  }
  writeFileSync(FILE, `${JSON.stringify(all, null, 2)}\n`);
}

test.each(all.cases)(
  "the Rust version has to find the same files for $patterns",
  ({ patterns, takes }) => {
    expect(globPaths(patterns, all.paths).toSorted()).toEqual(takes!);
  },
);
