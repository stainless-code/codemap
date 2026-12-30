import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { compilePattern } from "./application/text-search-pattern";

const CASES = join(
  import.meta.dir,
  "../rust/crates/codemap_search/tests/cases/patterns.jsonl",
);

interface Case {
  text: string;
  regex?: boolean;
  ignoreCase?: boolean;
  wholeWord?: boolean;
  line: string;
  found: [start: number, end: number] | null | "refused";
}

function find({ text, line, ...options }: Case): Case["found"] {
  let pattern: ReturnType<typeof compilePattern>;
  try {
    pattern = compilePattern({ texts: [text], ...options });
  } catch {
    return "refused";
  }
  const match = pattern.findIn(line);
  return match ? [match.start, match.end] : null;
}

test("the Rust version has to find the same in a line", () => {
  const lines = readFileSync(CASES, "utf8").trimEnd().split("\n");
  for (const line of lines) {
    const one = JSON.parse(line) as Case;
    expect({ line, found: find(one) }).toEqual({ line, found: one.found });
  }
});
