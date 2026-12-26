import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLI = join(import.meta.dir, "../index.ts");
const branch = (name: string) =>
  `export function ${name}(n: number) { if (n) { return 1; } return 2; }`;
const place = (line: number) => ({
  start: { line, column: 40 },
  end: { line, column: 45 },
});

const root = mkdtempSync(join(realpathSync(tmpdir()), "codemap-coverage-"));

function codemap(...args: string[]): string {
  const result = spawnSync(process.execPath, [CLI, "--root", root, ...args], {
    encoding: "utf8",
  });
  expect(result.status, result.stderr || result.stdout).toBe(0);
  return result.stdout;
}

const recipe = (id: string, ...args: string[]) =>
  JSON.parse(codemap("query", "--recipe", id, "--json", ...args));

beforeAll(() => {
  mkdirSync(join(root, "src"));
  writeFileSync(
    join(root, "src/a.ts"),
    [branch("half"), branch("never"), "export function empty() {}"].join("\n"),
  );
  writeFileSync(join(root, "src/b.ts"), branch("elsewhere"));
  writeFileSync(
    join(root, "coverage.json"),
    JSON.stringify({
      "src/a.ts": {
        path: "src/a.ts",
        statementMap: { 0: place(1), 1: place(1), 2: place(2) },
        s: { 0: 3, 1: 0, 2: 0 },
      },
    }),
  );
  codemap("--full");
  codemap("ingest-coverage", "coverage.json");
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("coverage for some functions", () => {
  it("exports-by-coverage has null for a function without an entry, after the measured ones", () => {
    const at = (name: string, line_start: number, coverage_pct: unknown) => ({
      name,
      file_path: "src/a.ts",
      line_start,
      coverage_pct,
    });
    expect(recipe("exports-by-coverage")).toEqual([
      at("never", 2, 0),
      at("half", 1, 50),
      at("empty", 3, null),
    ]);
  });

  it("symbols-by-crap-score has a score only for measured functions", () => {
    const rows = recipe("symbols-by-crap-score", "--params", "min_crap=0");
    expect(rows).toEqual([
      {
        name: "never",
        kind: "function",
        parent_name: null,
        file_path: "src/a.ts",
        line_start: 2,
        line_end: 2,
        complexity: 2,
        coverage_pct: 0,
        crap_score: 6,
      },
      {
        name: "half",
        kind: "function",
        parent_name: null,
        file_path: "src/a.ts",
        line_start: 1,
        line_end: 1,
        complexity: 2,
        coverage_pct: 50,
        crap_score: 2.5,
      },
    ]);
  });
});
