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
import { dirname, join } from "node:path";

import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";
import { RENAMED_RECIPES, unknownQueryRecipeMessage } from "./query-recipes";

installCodemapTestTeardown();

const CLI = join(import.meta.dir, "../index.ts");

type Row = Record<string, unknown>;

function createProject(files: Record<string, string>) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "codemap-facts-"));
  for (const [file, source] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), `${source}\n`);
  }
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [CLI, "--root", root, ...args], {
      encoding: "utf8",
    });
  const codemap = (...args: string[]): string => {
    const result = run(...args);
    expect(result.status, result.stderr || result.stdout).toBe(0);
    return result.stdout;
  };
  const recipe = (id: string, ...args: string[]): Row[] =>
    JSON.parse(codemap("query", "--recipe", id, "--json", ...args)) as Row[];
  return { root, run, codemap, recipe };
}

const FILES = {
  "src/a.ts": [
    "export function covered(n: number) { if (n) { return 1; } return 2; }",
    "export function unmeasured(n: number) { if (n) { return 1; } return 2; }",
    "export function orphan(n: number) { if (n) { return 1; } return 2; }",
  ].join("\n"),
  "src/b.ts":
    "export function zeroFn(n: number) { if (n) { return 1; } return 2; }",
  "lcov.info": [
    "SF:src/a.ts",
    "FN:1,covered",
    "FNDA:1,covered",
    "DA:1,1",
    "end_of_record",
    "SF:src/b.ts",
    "FN:1,zeroFn",
    "FNDA:0,zeroFn",
    "DA:1,0",
    "end_of_record",
    "",
  ].join("\n"),
};

describe("without any coverage loaded", () => {
  const project = createProject(FILES);
  beforeAll(() => void project.codemap("--full"));
  afterAll(() => rmSync(project.root, { recursive: true, force: true }));

  it("exported-functions-without-callers shows coverage_pct null, never 0", () => {
    const rows = project.recipe("exported-functions-without-callers");
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(row["coverage_pct"]).toBeNull();
  });

  it("exports-by-coverage and symbols-by-crap-score list nothing", () => {
    expect(project.recipe("exports-by-coverage")).toEqual([]);
    expect(
      project.recipe("symbols-by-crap-score", "--params", "min_crap=0"),
    ).toEqual([]);
    expect(project.recipe("files-by-coverage")).toEqual([]);
  });
});

describe("with partial coverage loaded", () => {
  const project = createProject(FILES);
  beforeAll(() => {
    project.codemap("--full");
    project.codemap("ingest-coverage", "lcov.info");
  });
  afterAll(() => rmSync(project.root, { recursive: true, force: true }));

  it("measured zero stays 0 and not measured stays null", () => {
    const rows = project.recipe("exported-functions-without-callers");
    const byName = Object.fromEntries(rows.map((r) => [r["name"], r]));
    expect(byName["zeroFn"]?.["coverage_pct"]).toBe(0);
    expect(byName["unmeasured"]?.["coverage_pct"]).toBeNull();
    expect(byName["orphan"]?.["coverage_pct"]).toBeNull();
    expect(byName["covered"]).toBeUndefined();
    for (const row of rows) expect(row).not.toHaveProperty("confidence");
  });

  it("exports-by-coverage orders measured values before nulls", () => {
    const rows = project.recipe("exports-by-coverage");
    expect(rows.map((r) => [r["name"], r["coverage_pct"]])).toEqual([
      ["zeroFn", 0],
      ["covered", 100],
      ["unmeasured", null],
      ["orphan", null],
    ]);
  });

  it("symbols-by-crap-score lists only measured symbols, with scores", () => {
    const rows = project.recipe(
      "symbols-by-crap-score",
      "--params",
      "min_crap=0",
    );
    expect(rows.map((r) => r["name"])).toEqual(["zeroFn", "covered"]);
    for (const row of rows) {
      expect(row["coverage_pct"]).not.toBeNull();
      expect(row["crap_score"]).not.toBeNull();
      expect(row).not.toHaveProperty("coverage_source");
    }
  });
});

describe("file rollup average coverage", () => {
  const project = createProject({
    "src/a.ts": [
      "export function hit(n: number) { if (n) { return 1; } return 2; }",
      "export function empty() {}",
    ].join("\n"),
    "coverage.json": JSON.stringify({
      "src/a.ts": {
        path: "src/a.ts",
        statementMap: {
          0: { start: { line: 1, column: 38 }, end: { line: 1, column: 39 } },
        },
        s: { 0: 2 },
        fnMap: {
          0: {
            name: "hit",
            decl: { start: { line: 1, column: 16 } },
            loc: {
              start: { line: 1, column: 16 },
              end: { line: 1, column: 58 },
            },
          },
          1: {
            name: "empty",
            decl: { start: { line: 2, column: 16 } },
            loc: {
              start: { line: 2, column: 16 },
              end: { line: 2, column: 25 },
            },
          },
        },
      },
    }),
  });
  beforeAll(() => {
    project.codemap("--full");
    project.codemap("ingest-coverage", "coverage.json");
  });
  afterAll(() => rmSync(project.root, { recursive: true, force: true }));

  it("averages only rows with a measured percentage", () => {
    const payload = JSON.parse(project.codemap("file", "src/a.ts")) as {
      coverage: { avg_coverage_pct: number | null } | null;
    };
    expect(payload.coverage?.avg_coverage_pct).toBe(100);
  });
});

describe("determinism", () => {
  const tied = (name: string) =>
    `export function ${name}() {\n  return 1;\n}\n`;
  const project = createProject({
    "src/x.ts": tied("fx"),
    "src/y.ts": tied("fy"),
    "src/z.ts": tied("fz"),
  });
  const answers = () => ({
    filesLargest: project.codemap(
      "query",
      "--recipe",
      "files-largest",
      "--json",
    ),
    largeFunctions: project.codemap(
      "query",
      "--recipe",
      "large-functions",
      "--json",
      "--params",
      "min_lines=1",
    ),
    noCallers: project.codemap(
      "query",
      "--recipe",
      "exported-functions-without-callers",
      "--json",
    ),
  });
  beforeAll(() => void project.codemap("--full"));
  afterAll(() => rmSync(project.root, { recursive: true, force: true }));

  it("gives the same answer twice and after an incremental update", () => {
    const first = answers();
    expect(answers()).toEqual(first);
    writeFileSync(
      join(project.root, "src/x.ts"),
      `${tied("fx").replace("return 1;", "return 2;")}\n`,
    );
    project.codemap();
    expect(answers()).toEqual(first);
  });
});

describe("renamed recipes", () => {
  const project = createProject({ "src/a.ts": "export const a = 1;" });
  beforeAll(() => void project.codemap("--full"));
  afterAll(() => rmSync(project.root, { recursive: true, force: true }));

  it.each(Object.entries(RENAMED_RECIPES))(
    "%s errors with its new name",
    (oldName, newName) => {
      expect(unknownQueryRecipeMessage(oldName)).toContain(
        `renamed to "${newName}"`,
      );
    },
  );

  it("the CLI error names the new recipe", () => {
    const result = project.run(
      "query",
      "--recipe",
      "untested-and-dead",
      "--json",
    );
    expect(result.status).not.toBe(0);
    const payload = JSON.parse(result.stdout) as { error: string };
    expect(payload.error).toContain(
      'renamed to "exported-functions-without-callers"',
    );
  });
});
