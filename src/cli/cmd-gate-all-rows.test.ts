import { describe, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  commitProjectFiles,
  initGitRepository,
  writeProjectFiles,
} from "../test-helpers/git-repo";
import { tempDirs } from "../test-helpers/temp-dirs";

const makeDir = tempDirs();
const CLI = join(import.meta.dir, "..", "index.ts");
const CONFIG = ".codemap/config.json";

type Files = Record<string, string>;
interface Gate {
  name: string;
  count: number;
  warnings?: string[];
}
interface Answer {
  error?: string;
  gates: (Gate & { rows: Record<string, unknown>[]; actions?: object[] })[];
  changes?: { gates: { after_merge: object }[] };
}

const numbers = (count: number) => Array.from({ length: count }, (_, i) => i);
const config = (gates: object[], settings: object = {}) =>
  JSON.stringify({ ...settings, gates });

function project(files: Files): string {
  const root = makeDir("codemap-gate-rows-");
  initGitRepository(root);
  commitProjectFiles(root, "base", files);
  return root;
}

function run(root: string, ...args: string[]) {
  const { exitCode, stdout, stderr } = Bun.spawnSync(
    [process.execPath, CLI, "--root", root, ...args],
    { cwd: root, env: { ...process.env } },
  );
  return {
    code: exitCode,
    out: stdout.toString().trimEnd(),
    err: stderr.toString().trimEnd(),
  };
}

function gateAnswer(root: string, ...args: string[]): Answer {
  const answer: Answer = JSON.parse(run(root, "gate", "--json", ...args).out);
  expect(answer.error).toBeUndefined();
  return answer;
}

function gateJson(root: string, ...args: string[]) {
  const { gates, changes } = gateAnswer(root, ...args);
  return {
    changes,
    gates: gates.map(({ rows: _rows, actions: _actions, ...gate }) => gate),
  };
}

const countsOf = ({ gates }: { gates: Gate[] }) =>
  Object.fromEntries(gates.map(({ name, count }) => [name, count]));

const unusedExports = (count: number) =>
  numbers(count)
    .map((i) => `export const value${i} = ${i};\n`)
    .join("");

const deadCode = { name: "g", recipe: "unimported-exports", level: "error" };

it("counts the exports beyond the first 50", () => {
  const root = project({
    "src/main.ts": 'import "./values";',
    "src/values.ts": unusedExports(80),
    [CONFIG]: config([{ ...deadCode, max: 60 }]),
  });
  const { code, out } = run(root, "gate");
  expect(out).toBe("Gates: fail\nfail  g (error)  80 found, your limit is 60");
  expect(code).toBe(1);

  const markdown = run(root, "gate", "--format", "markdown").out;
  expect(
    markdown.split("\n").filter((line) => /value/.test(line)),
  ).toHaveLength(50);
  expect(markdown).toContain("- … and 30 more");
});

it("says in every format that the gate's own row_limit cuts rows", () => {
  const limited = (row_limit: number) =>
    config([{ ...deadCode, params: { row_limit }, max: 75 }]);
  const root = project({
    "src/main.ts": 'import "./values";',
    "src/values.ts": unusedExports(80),
    [CONFIG]: limited(70),
  });
  const warning =
    "unimported-exports shows 70 of 80 rows. For the rest, raise the parameter row_limit (-1 for all) or pass a folder as path_prefix.";
  const notice = `Gate "g": ${warning}`;
  const as = (format: string) => run(root, "gate", "--format", format).out;

  expect(gateJson(root).gates).toMatchObject([
    { count: 70, warnings: [warning] },
  ]);
  expect(run(root, "gate").out).toBe(
    `Gates: pass\npass  g (error)  70 found, your limit is 75\n  ${warning}`,
  );
  expect(as("annotations")).toBe(`::notice::${notice}`);
  expect(as("markdown")).toContain(`- \`${notice}\``);
  const sarif = join(root, "gate.sarif");
  writeFileSync(sarif, as("sarif"));
  expect(run(root, "pr-comment", sarif).out).toContain(`- \`${notice}\``);

  writeProjectFiles(root, { [CONFIG]: limited(80) });
  const [whole] = gateJson(root).gates;
  expect(whole).toMatchObject({ count: 80, status: "fail" });
  expect(whole).not.toHaveProperty("warnings");
});

const nested = (name: string, depth: number) =>
  `export function ${name}(a: number) { ${"if (a) { ".repeat(depth)}${"} ".repeat(depth)}}\n`;

describe("an introduced gate", () => {
  const complex = {
    recipe: "functions-by-cognitive-complexity",
    scope: "introduced",
    level: "error",
  };
  const gates = config([
    { ...complex, name: "default" },
    { ...complex, name: "all", params: { row_limit: -1 } },
    { ...complex, name: "first 50", params: { row_limit: 50 } },
  ]);
  const ranked = (depths: number[]) =>
    depths.map((depth, i) => nested(`f${i}`, depth)).join("");
  const more = numbers(50).map(() => 8);
  const answer = (base: number[], head: number[]) => {
    const root = project({ "src/a.ts": ranked(base), [CONFIG]: gates });
    commitProjectFiles(root, "head", { "src/a.ts": ranked(head) });
    return gateJson(root, "--base", "HEAD~1");
  };

  it("doesn't count a function that moves up into the first 50", () => {
    const result = answer([...more, 6], [1, ...more.slice(1), 6]);
    expect(countsOf(result)).toEqual({ default: 0, all: 0, "first 50": 1 });
    const [whole, , cut] = result.gates;
    expect(whole).not.toHaveProperty("warnings");
    expect(cut.warnings?.[0]).toStartWith(
      "At the merge base, functions-by-cognitive-complexity shows 50 of 51 rows.",
    );
  });

  it("counts a function that isn't among the first 50", () => {
    const result = answer([...more, 1], [...more, 6]);
    expect(countsOf(result)).toEqual({ default: 1, all: 1, "first 50": 0 });
    expect(result.gates[2].warnings?.[0]).toStartWith(
      "functions-by-cognitive-complexity shows 50 of 51 rows.",
    );
  });
});

const listNames = (extra: string): Files => ({
  ".codemap/recipes/names.sql": `WITH params(min_length, row_limit) AS (SELECT ?, ?)
SELECT file_path, name FROM exports, params WHERE length(name) >= min_length
ORDER BY name LIMIT (SELECT CASE row_limit WHEN 0 THEN -1 ELSE row_limit END FROM params)`,
  ".codemap/recipes/names.md": `---
params:
  - name: min_length
    type: number
    default: 2
    no_limit: 0
  - name: row_limit
    type: number
    default: 1${extra}
---
Names of exports.
`,
});

describe("a project recipe", () => {
  const source = {
    "src/a.ts":
      "export const a = 1;\nexport const bb = 2;\nexport const cc = 3;\n",
  };
  const gate = { name: "names", recipe: "names", level: "error", max: 5 };

  it("counts all rows with the no_limit of row_limit, and keeps the other defaults", () => {
    const root = project({
      ...source,
      ...listNames("\n    no_limit: 0"),
      [CONFIG]: config([gate]),
    });
    writeProjectFiles(root, {
      ...listNames(""),
      [CONFIG]: config([
        gate,
        { ...gate, name: "whole" },
        { ...gate, name: "cut", params: { row_limit: 1 } },
      ]),
    });

    const { gates, changes } = gateJson(root, "--base", "main");
    expect(gates).toMatchObject([{ name: "names", count: 2 }]);
    expect(gates[0]).not.toHaveProperty("warnings");
    expect(changes?.gates.map(({ after_merge }) => after_merge)).toEqual([
      { count: 1, max: 5, warnings: [expect.stringContaining("1 of 2 rows")] },
      { count: 1, max: 5, warnings: [expect.stringContaining("1 of 2 rows")] },
      { count: 1, max: 5, warnings: [expect.stringContaining("1 of 2 rows")] },
    ]);
  });

  it("says that rows are missing when it doesn't name a no_limit", () => {
    const root = project({
      ...source,
      ...listNames(""),
      [CONFIG]: config([gate]),
    });
    expect(gateJson(root).gates).toMatchObject([
      {
        count: 1,
        warnings: [expect.stringContaining("names shows 1 of 2 rows")],
      },
    ]);
  });
});

describe("a limit that isn't the last LIMIT", () => {
  const source = {
    "src/a.ts": unusedExports(3),
    "src/b.ts": unusedExports(3),
  };
  const limits = (...names: string[]) =>
    `---\nparams:\n${names.map((name) => `  - name: ${name}\n    type: number\n    default: 1\n    no_limit: -1\n`).join("")}---\nNames.\n`;
  const shows = (count: number, limitNames: string) => ({
    count,
    warnings: [
      expect.stringMatching(
        new RegExp(`^\\S+ shows ${count} of 6 rows\\. .* ${limitNames}\\.$`),
      ),
    ],
  });

  it("names each limit that cuts rows, and only these", () => {
    const own = (params: object, i: number) => ({
      name: `g${i}`,
      recipe: "by-file",
      level: "note",
      params,
    });
    const root = project({
      ...source,
      ".codemap/recipes/by-file.sql": `WITH params(group_limit, row_limit) AS (SELECT ?, ?),
first_files AS (
  SELECT DISTINCT file_path FROM exports ORDER BY 1 LIMIT (SELECT group_limit FROM params)
)
SELECT file_path, name FROM exports JOIN first_files USING (file_path)
ORDER BY 1, 2 LIMIT (SELECT row_limit FROM params)`,
      ".codemap/recipes/by-file.md": limits("group_limit", "row_limit"),
      [CONFIG]: config(
        [
          {},
          { row_limit: 2 },
          { group_limit: 1 },
          { group_limit: 1, row_limit: 2 },
          { group_limit: 2, row_limit: 2 },
        ].map(own),
      ),
    });
    const { gates } = gateJson(root);
    expect(gates).toMatchObject([
      { count: 6 },
      shows(2, "parameter row_limit \\(-1 for all\\)"),
      shows(3, "parameter group_limit \\(-1 for all\\)"),
      shows(
        2,
        "parameters group_limit \\(-1 for all\\) and row_limit \\(-1 for all\\)",
      ),
      shows(2, "parameter row_limit \\(-1 for all\\)"),
    ]);
    expect(gates[0]).not.toHaveProperty("warnings");
  });

  it("counts the rows that come out", () => {
    const recipe = "unimported-exports";
    const root = project({
      ...source,
      [`.codemap/recipes/${recipe}.sql`]: `WITH first_names AS (
  SELECT DISTINCT name FROM exports ORDER BY 1 LIMIT ?
)
SELECT file_path, name FROM exports JOIN first_names USING (name)`,
      [`.codemap/recipes/${recipe}.md`]: limits("row_limit"),
      [CONFIG]: config([{ ...deadCode, params: { row_limit: 2 } }]),
    });
    expect(gateJson(root).gates).toMatchObject([
      shows(4, "parameter row_limit \\(-1 for all\\)"),
    ]);
  });
});

it("counts all rows in changed files, and says how many of them a limit cuts", () => {
  const changed = { ...deadCode, scope: "changed" };
  const root = project({
    "src/main.ts": 'import "./a";\nimport "./z";',
    "src/a.ts": unusedExports(50),
    "src/z.ts": unusedExports(50),
    [CONFIG]: config([
      changed,
      { ...changed, name: "cut", params: { row_limit: 60 } },
    ]),
  });
  writeProjectFiles(root, { "src/z.ts": `${unusedExports(50)}// changed\n` });
  const { gates } = gateJson(root, "--base", "HEAD");
  expect(gates).toMatchObject([
    { count: 50 },
    {
      count: 10,
      warnings: [
        expect.stringContaining("shows 10 of 50 rows in changed files"),
      ],
    },
  ]);
  expect(gates[0]).not.toHaveProperty("warnings");
});

it("gives a finding one signal_id, whatever the limit of the list", () => {
  const gates = [undefined, 60, 70].map((row_limit) => ({
    ...deadCode,
    name: `limit ${row_limit}`,
    max: 100,
    ...(row_limit !== undefined && { params: { row_limit } }),
  }));
  const root = project({
    "src/main.ts": 'import "./values";',
    "src/values.ts": unusedExports(80),
    [CONFIG]: config(gates),
  });
  const surface = join(makeDir("codemap-gate-surface-"), "surface.json");
  run(
    root,
    "query",
    "--json",
    "--recipe",
    deadCode.recipe,
    "--params",
    "row_limit=-1",
    "--surface",
    surface,
  );
  const report = join(makeDir("codemap-gate-report-"), "gate.json");
  writeFileSync(report, run(root, "gate", "--json").out);

  const { code, out } = run(
    root,
    "verify",
    "--surface",
    surface,
    "--doc",
    report,
    "--json",
  );
  expect(code).toBe(0);
  expect(JSON.parse(out).citations).toHaveLength(80);
});

const COPIED = `{ let sum = 0; for (const item of [1, 2, 3]) { sum += item * 2; if (sum > 10) sum -= 1; if (sum > 20) sum -= 2; if (sum > 30) sum -= 3; if (sum > 40) sum -= 4; } }`;

function shapeOf(i: number): string {
  return numbers(7)
    .map((bit) => ((i >> bit) & 1 ? "while (a) { a--; }" : "if (a) { a++; }"))
    .join("\n");
}

function largeProject(): Files {
  const files: Files = {
    "package.json": "{}",
    "src/main.ts": 'import "./index";\nimport "./states";',
    "src/index.ts": unusedExports(501),
    "src/states.ts": `export enum State { ${numbers(60)
      .map((i) => `State${i}`)
      .join(", ")} }\n`,
    "src/target.ts": `export const target = 1;\nexport function same() ${COPIED}\n`,
  };
  for (const i of numbers(201)) {
    files[`src/f${i}.ts`] = `import { target } from "./target";
import { z${i} } from "zod"; import "undeclared-${i}";
import { helper${(i + 1) % 201} } from "./f${(i + 1) % 201}";
export const helper${i} = [z${i}, target, helper${(i + 1) % 201}];
/** @internal */
export function work${i}(a: number) { ${"if (a) { ".repeat(6)}${"\n".repeat(50)}${"} ".repeat(6)}}
function one(a: number) {\n${shapeOf(i)}\n}
function two(a: number) {\n${shapeOf(i)}\n}
one(target);
${i < 40 ? `function same() ${COPIED}` : ""}
`;
  }
  return files;
}

const coverage = [
  ...numbers(201).map(
    (i) => `SF:src/f${i}.ts\nFN:6,work${i}\nDA:6,0\nend_of_record\n`,
  ),
  ...["index", "states", "target"].map(
    (name) => `SF:src/${name}.ts\nDA:1,1\nend_of_record\n`,
  ),
].join("");

const QUESTIONS: Record<string, object> = {
  "copies-of-file": { target: "src/target.ts" },
  "find-call-sites": { callee: "one" },
  "find-symbol-references": { name: "target", file_path: "src/target.ts" },
  "importers-of-file": { target: "src/target.ts" },
  "package-usage": { package: "zod" },
  "public-api": { entry: "src/index.ts" },
};

const GROUPS: Record<string, string> = {
  clones: "group_id",
  duplicates: "body_hash",
};

it("counts every row of every bundled recipe that shows only a part by default", () => {
  const settings = { churn: { lines: true }, clones: { enabled: true } };
  const root = project({
    ...largeProject(),
    [CONFIG]: JSON.stringify(settings),
  });
  run(root, "--full");
  const report = join(makeDir("codemap-gate-coverage-"), "lcov.info");
  writeFileSync(report, coverage);
  run(root, "ingest-coverage", report);

  const recipes: {
    id: string;
    params?: { name: string; default?: unknown }[];
  }[] = JSON.parse(run(root, "recipes", "--json").out);
  const shortened = recipes.flatMap(({ id, params = [] }) =>
    params
      .filter(
        (param) =>
          /^(row|group)_limit$/.test(param.name) && param.default !== -1,
      )
      .map((limit) => ({ id, limit })),
  );
  expect(shortened.length).toBeGreaterThan(15);
  const answer = (
    own: (limit: { name: string; default?: unknown }) => object,
  ) => {
    const gates = shortened.map(({ id, limit }) => ({
      name: id,
      recipe: id,
      level: "note",
      params: { ...QUESTIONS[id], ...own(limit) },
    }));
    writeProjectFiles(root, { [CONFIG]: config(gates, settings) });
    return gateAnswer(root);
  };
  const whole = answer(() => ({}));
  expect(countsOf(whole)).toEqual(
    countsOf(answer(({ name }) => ({ [name]: -1 }))),
  );
  expect(whole.gates.filter(({ warnings }) => warnings !== undefined)).toEqual(
    [],
  );
  const first = answer((limit) => ({ [limit.name]: limit.default }));
  const listed = ({ gates }: Answer, id: string): string => {
    const { rows } = gates.find(({ name }) => name === id)!;
    const group = GROUPS[id];
    const things = group === undefined ? rows : rows.map((row) => row[group]);
    return new Set(things).size.toLocaleString("en-US");
  };
  expect(
    first.gates.map(({ warnings }) => warnings?.[0]?.split(".")[0]),
  ).toEqual(
    shortened.map(({ id }) => {
      const unit = GROUPS[id] === undefined ? "rows" : "groups";
      return `${id} shows ${listed(first, id)} of ${listed(whole, id)} ${unit}`;
    }),
  );
}, 120_000);
