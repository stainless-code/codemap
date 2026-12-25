import { beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { tempDirs } from "../test-helpers/temp-dirs";

const indexTs = join(import.meta.dir, "..", "index.ts");
const LIMIT_MS = 60_000;

const makeDir = tempDirs();
let root: string;

function run(...args: string[]) {
  return Bun.spawnSync([process.execPath, indexTs, "--root", root, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
}

function codemap(...args: string[]): string {
  const proc = run(...args);
  if (proc.exitCode !== 0) {
    throw new Error(
      `codemap ${args.join(" ")} exited ${proc.exitCode}: ${proc.stderr.toString()}${proc.stdout.toString()}`,
    );
  }
  return proc.stdout.toString();
}

const recipeNames = (id: string, params: string): string[] =>
  (
    JSON.parse(
      codemap("query", "--json", "--recipe", id, "--params", params),
    ) as Array<{ name: string }>
  ).map((row) => row.name);

const CASES: Array<{
  name: string;
  body: string;
  cognitive: number;
  nesting: number;
}> = [
  {
    name: "flatChain",
    body: "if (a) {} else if (b) {} else if (c) {} else if (d) {} else if (e) {}",
    cognitive: 5,
    nesting: 1,
  },
  {
    name: "chainWithElse",
    body: "if (a) {} else if (b) {} else {}",
    cognitive: 3,
    nesting: 1,
  },
  {
    name: "loopInElseIf",
    body: "if (a) {} else if (b) { for (;;) {} }",
    cognitive: 4,
    nesting: 2,
  },
  {
    name: "ifInElse",
    body: "if (a) { if (b) {} } else { for (;;) {} }",
    cognitive: 6,
    nesting: 2,
  },
  {
    name: "ifInElseBlock",
    body: "if (a) {} else { if (b) {} }",
    cognitive: 4,
    nesting: 2,
  },
  {
    name: "plainSwitch",
    body: "switch (a) { case 1: break; case 2: break; case 3: break; default: break; }",
    cognitive: 1,
    nesting: 0,
  },
  {
    name: "ifInCase",
    body: "switch (a) { case 1: if (b) {} break; default: if (c) {} }",
    cognitive: 5,
    nesting: 1,
  },
  {
    name: "switchInIf",
    body: "if (a) { switch (b) { case 1: break; } }",
    cognitive: 3,
    nesting: 1,
  },
  {
    name: "oneRun",
    body: "return a && b && c && d;",
    cognitive: 1,
    nesting: 0,
  },
  { name: "orRun", body: "return a || b || c;", cognitive: 1, nesting: 0 },
  {
    name: "threeRuns",
    body: "return a && b && c || d || e && f;",
    cognitive: 3,
    nesting: 0,
  },
  {
    name: "mixedInBrackets",
    body: "return a && (b || c) && d;",
    cognitive: 3,
    nesting: 0,
  },
  {
    name: "negatedRun",
    body: "return a && !(b && c);",
    cognitive: 2,
    nesting: 0,
  },
  {
    name: "typedRun",
    body: "return (a && b) as boolean && c! && (d && e) satisfies boolean;",
    cognitive: 1,
    nesting: 0,
  },
  { name: "nullish", body: "return a ?? b ?? c;", cognitive: 0, nesting: 0 },
  { name: "runInIf", body: "if (a && b || c) {}", cognitive: 3, nesting: 1 },
  {
    name: "ternaryInCondition",
    body: "if (a ? b : c) {} while (d ? e : f) {}",
    cognitive: 4,
    nesting: 2,
  },
  {
    name: "ternaryInBody",
    body: "if (a) { return b ? 1 : 2; }",
    cognitive: 3,
    nesting: 2,
  },
  {
    name: "labels",
    body: "outer: for (;;) { for (;;) { if (a) continue outer; if (b) break outer; if (c) break; } }",
    cognitive: 14,
    nesting: 3,
  },
  {
    name: "catches",
    body: "try { if (a) {} } catch { if (b) {} } finally { if (c) {} }",
    cognitive: 5,
    nesting: 2,
  },
  {
    name: "outerOfHelper",
    body: "if (a) {} const inner = () => { if (b) {} }; return inner;",
    cognitive: 1,
    nesting: 1,
  },
];

const DEEP =
  "export function deep(a: number) { if (a) { if (a) { if (a) { if (a) {} } } } }\n";
const WIDE = `export function wide(a: number) { ${"if (a) {} ".repeat(16)}}\n`;

const branchy = (name: string) =>
  `export function ${name}(n: number) { ${"if (n) {} ".repeat(10)}}\n`;

const FILES: Record<string, string> = {
  "package.json": "{}\n",
  "src/cases.ts": CASES.map(
    (c) => `export function ${c.name}(...v: any[]): any { ${c.body} }`,
  ).join("\n"),
  "src/shapes.ts": DEEP + WIDE,
  "src/alone.ts": branchy("untested"),
  "src/reached.ts": branchy("reached") + "export const seen = 1;\n",
  "src/called.ts": branchy("called"),
  "lcov.info": [
    "SF:src/alone.ts",
    "FN:1,untested",
    "FNDA:0,untested",
    "DA:1,0",
    "end_of_record",
    "SF:src/reached.ts",
    "FN:1,reached",
    "FNDA:0,reached",
    "DA:1,0",
    "end_of_record",
    "SF:src/called.ts",
    "FN:1,called",
    "FNDA:1,called",
    "DA:1,1",
    "end_of_record",
    "SF:src/shapes.ts",
    "FN:2,wide",
    "FNDA:0,wide",
    "DA:2,0",
    "end_of_record",
    "",
  ].join("\n"),
  "src/called.test.ts": [
    'import { called } from "./called";',
    'import { seen } from "./reached";',
    "called(seen);",
    "",
  ].join("\n"),
};

beforeAll(() => {
  root = makeDir("complexity-rules-");
  for (const [path, content] of Object.entries(FILES)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  codemap("--full");
  codemap("ingest-coverage", "lcov.info");
}, LIMIT_MS);

describe("scores and depth per function", () => {
  it(
    "follows the rules",
    () => {
      const rows = JSON.parse(
        codemap(
          "query",
          "--json",
          "SELECT name, cognitive_complexity AS cognitive, nesting_depth AS nesting FROM symbols WHERE file_path = 'src/cases.ts' AND kind = 'function' AND parent_name IS NULL ORDER BY line_start",
        ),
      ) as Array<{ name: string; cognitive: number; nesting: number }>;
      expect(rows).toEqual(
        CASES.map(({ name, cognitive, nesting }) => ({
          name,
          cognitive,
          nesting,
        })),
      );
    },
    LIMIT_MS,
  );
});

describe("functions-by-cognitive-complexity --params min_nesting", () => {
  it(
    "keeps only functions that are nested that deep",
    () => {
      expect(
        recipeNames(
          "functions-by-cognitive-complexity",
          "min_score=0,min_nesting=4",
        ),
      ).toEqual(["deep"]);
      expect(
        recipeNames("functions-by-cognitive-complexity", "min_nesting=0"),
      ).toEqual(["wide"]);
      expect(
        recipeNames("functions-by-cognitive-complexity", "min_nesting=1"),
      ).toEqual(["wide"]);
      expect(
        recipeNames("functions-by-cognitive-complexity", "min_nesting=2"),
      ).toEqual([]);
    },
    LIMIT_MS,
  );
});

describe("symbols-by-crap-score --params min_complexity and max_coverage", () => {
  const filtered = (params: string) =>
    recipeNames("symbols-by-crap-score", `min_crap=0,${params}`).sort();

  it(
    "keeps functions at or above the complexity and at or below the coverage",
    () => {
      expect(filtered("min_complexity=11")).toEqual([
        "called",
        "reached",
        "untested",
        "wide",
      ]);
      expect(filtered("min_complexity=11,max_coverage=40")).toEqual([
        "reached",
        "untested",
        "wide",
      ]);
      expect(filtered("min_complexity=11,max_coverage=39")).toEqual([
        "reached",
        "untested",
        "wide",
      ]);
      expect(filtered("min_complexity=12,max_coverage=39")).toEqual(["wide"]);
    },
    LIMIT_MS,
  );
});

describe("recipes that became parameters", () => {
  it.each(["deeply-nested-functions", "high-complexity-untested"])(
    "%s is unknown",
    (id) => {
      const proc = run("query", "--json", "--recipe", id);
      expect(proc.exitCode).not.toBe(0);
      expect(proc.stdout.toString() + proc.stderr.toString()).toContain(
        "unknown recipe",
      );
    },
    LIMIT_MS,
  );
});
