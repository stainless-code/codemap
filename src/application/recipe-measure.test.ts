import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "bun:test";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { createCodemap } from "../api";
import { closeDb, openDb } from "../db";
import { fixtureGitEnv } from "../test-helpers/git-env";
import {
  commitProjectFiles,
  gitRun,
  initGitRepository,
  writeProjectFiles,
} from "../test-helpers/git-repo";
import { writeProjectRecipe } from "../test-helpers/project-recipe";
import {
  installCodemapTestTeardown,
  resetRuntimeForTest,
} from "../test-helpers/runtime-reset";
import { tempDirs } from "../test-helpers/temp-dirs";
import { handleRequest } from "./http-server";
import { createMcpServer } from "./mcp-server";
import {
  getQueryRecipeIdentity,
  listQueryRecipeCatalog,
} from "./query-recipes";
import { answerPreparedRecipe } from "./tool-handlers";
import type { QueryRecipeArgs } from "./tool-handlers";

installCodemapTestTeardown();
const tempDir = tempDirs();

type Row = Record<string, unknown>;

let root = "";
let http: Server;

const fn = (name: string, lines: number): string =>
  lines === 1
    ? `export function ${name}() {}\n`
    : `export function ${name}() {${"\n".repeat(lines - 1)}}\n`;

const COPIED = `export function total(items: { price: number; count: number }[]) {
  let sum = 0;
  for (const item of items) {
    sum += item.price * item.count;
    if (sum > 1000) sum -= 10;
    if (sum > 2000) sum -= 20;
    if (sum > 3000) sum -= 30;
  }
  return sum;
}
`;

const upTo27 = Array.from({ length: 27 }, (_, i) => fn(`of${i + 1}`, i + 1));

const testFile = (inOuter2: string): string =>
  [
    ...Array.from({ length: 14 }, (_, i) => fn(`test${i + 1}`, i + 1)),
    "function outer1() {\n  function onceThenTwice() {}\n}\n",
    `function outer2() {\n  function ${inOuter2}() {}\n}\n`,
    "function twiceThenOnce() {}\n",
  ].join("");

function valuesRecipe(
  id: string,
  rows: string[],
  end: string,
  column = "size",
): void {
  writeProjectRecipe(
    root,
    id,
    `-- Is this a parameter? No.
WITH things(name, file_path, size) AS (VALUES ${rows.join(", ")})
SELECT name, file_path, size, '?;' AS mark FROM things WHERE size IS NULL OR size-?1 >= 0 ${end}`,
    `---
measure:
  column: ${column}
  things: things
  path: file_path
  name: name
params:
  - name: min_size
    type: number
    default: 0
    no_limit: -1
---
Things of a test.
`,
  );
}

const things = (count: number): string[] =>
  Array.from({ length: count }, (_, i) => `('n${i}', 'src/a.ts', ${i})`);

beforeAll(async () => {
  root = tempDir("codemap-measure-");
  initGitRepository(root);
  commitProjectFiles(root, "start", {
    ".codemap/config.json": '{"clones": {"enabled": true, "minTokens": 30}}\n',
    "src/start.ts": fn("start", 1),
  });
  gitRun(root, "tag", "start");
  gitRun(root, "rm", "-q", "src/start.ts");
  commitProjectFiles(root, "base", {
    ".gitignore": ".codemap/index.db*\n.codemap/audit-cache/\n",
    ".codemap/config.json": '{"clones": {"enabled": true}}\n',
    "package.json": "{}\n",
    "src/sizes.ts": [...upTo27, fn("pair", 28), fn("grown", 38)].join(""),
    "src/sizes.test.ts": testFile("twiceThenOnce"),
  });
  gitRun(root, "switch", "-q", "-c", "change");
  commitProjectFiles(root, "change", {
    "src/sizes.ts": [
      ...upTo27,
      fn("pair", 28),
      fn("added", 28),
      fn("grown", 40),
    ].join(""),
    "src/sizes.test.ts": testFile("onceThenTwice"),
  });
  gitRun(root, "switch", "-q", "main");
  commitProjectFiles(root, "main moves on", {
    "src/sizes.ts": fn("grown", 100),
  });
  gitRun(root, "switch", "-q", "change");

  valuesRecipe("twenty", things(20), "ORDER BY name DESC;");
  valuesRecipe(
    "one-unmeasured",
    [...things(20), "('unmeasured', 'src/a.ts', NULL)"],
    "ORDER BY size DESC",
  );
  writeProjectRecipe(
    root,
    "mixed-parameters",
    `WITH things(file_path, size) AS (VALUES ${things(20)
      .map((thing) => thing.replace(/'n\d+', /, ""))
      .join(", ")})
SELECT file_path, size, ?2 AS b, ?1 AS a, ? AS c FROM things`,
    `---
measure:
  column: size
  things: things
  path: file_path
params:
${["a", "b", "c"].map((name) => `  - name: ${name}\n    type: string\n    default: ${name}\n    changes_value: true`).join("\n")}
---
Things of a test.
`,
  );
  valuesRecipe("wrong-column", things(20), "ORDER BY name", "sizee");
  valuesRecipe("all-unmeasured", ["('one', 'src/a.ts', NULL)"], "");
  const cm = await createCodemap({ root });
  await cm.index({ mode: "full", quiet: true });

  http = createServer((req, res) => {
    void handleRequest(req, res, {
      version: "0.0.0-test",
      root,
      host: "127.0.0.1",
      port: 0,
      token: undefined,
    });
  });
  await new Promise<void>((done) => http.listen(0, "127.0.0.1", done));
}, 60_000);

beforeEach(async () => {
  await createCodemap({ root });
});

afterAll(() => {
  http.close();
});

async function ask(args: QueryRecipeArgs): Promise<Row[]> {
  const result = await answerPreparedRecipe(args, root);
  if (!result.ok) throw new Error(result.error);
  return result.payload as Row[];
}

const pick = (rows: Row[], names: string[], ...columns: string[]) =>
  names.map((name) => {
    const row = rows.find((candidate) => candidate["name"] === name)!;
    return [name, ...columns.map((column) => row[column])];
  });

const ALL = { min_lines: 0, row_limit: -1 };

describe("position", () => {
  it("is the share of functions with fewer lines, rounded down, equal ones sharing it", async () => {
    const rows = await ask({
      recipe: "large-functions",
      params: ALL,
      position: true,
    });
    expect(
      pick(
        rows,
        ["of1", "of3", "pair", "added", "grown"],
        "body_line_count",
        "position_pct",
      ),
    ).toEqual([
      ["of1", 1, 0],
      ["of3", 3, 6.6],
      ["pair", 28, 90],
      ["added", 28, 90],
      ["grown", 40, 96.6],
    ]);
    expect(rows[0]).toMatchObject({
      name: "grown",
      measured: "body_line_count",
      compared_with: "30 functions outside tests",
    });
  });

  it("compares with the whole project, whatever the list is cut to", async () => {
    const rows = await ask({
      recipe: "large-functions",
      params: { min_lines: 28, path_prefix: "src/sizes.ts", row_limit: 1 },
      position: true,
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      position_pct: 96.6,
      compared_with: "30 functions outside tests",
    });
  });

  it("compares tests apart, and gives none among fewer than 20", async () => {
    const rows = await ask({
      recipe: "large-functions",
      params: ALL,
      position: true,
    });
    expect(pick(rows, ["test14"], "position_pct", "compared_with")).toEqual([
      ["test14", null, "functions in tests: 19, a position needs 20"],
    ]);
  });

  it("works for a project's recipe, from 20 things on, and keeps its order", async () => {
    const rows = await ask({
      recipe: "twenty",
      params: { min_size: 17 },
      position: true,
    });
    expect(rows).toEqual(
      [19, 18, 17].map((size) => ({
        name: `n${size}`,
        file_path: "src/a.ts",
        size,
        mark: "?;",
        measured: "size",
        position_pct: size * 5,
        compared_with: "20 things outside tests",
      })),
    );
  });

  it("numbers a plain ? after the highest number, as SQLite does", async () => {
    const [plain] = await ask({ recipe: "mixed-parameters" });
    const [row] = await ask({ recipe: "mixed-parameters", position: true });
    expect(plain).toMatchObject({ a: "a", b: "b", c: "c" });
    expect(row).toMatchObject(plain!);
  });

  it("leaves out a thing without a measured value", async () => {
    const rows = await ask({ recipe: "one-unmeasured", position: true });
    expect(
      pick(rows, ["n19", "unmeasured"], "position_pct", "compared_with"),
    ).toEqual([
      ["n19", 95, "20 things outside tests"],
      ["unmeasured", null, "20 things outside tests"],
    ]);
  });

  it("names the things of the group also when nothing in it was measured", async () => {
    const rows = await ask({ recipe: "all-unmeasured", position: true });
    expect(pick(rows, ["one"], "position_pct", "compared_with")).toEqual([
      ["one", null, "things outside tests: 0, a position needs 20"],
    ]);
  });

  it("says files or functions, whichever the parameters list", async () => {
    const compared = async (by_symbol: boolean) =>
      (
        await ask({
          recipe: "churn-complexity",
          params: { by_symbol, path_prefix: "src/sizes.ts" },
          position: true,
        })
      )[0]!["compared_with"];
    expect(await compared(true)).toBe("30 functions outside tests");
    expect(await compared(false)).toBe(
      "files outside tests: 1, a position needs 20",
    );
  });
});

describe("base", () => {
  it("gives the value at the merge base, also when the list left the function out there", async () => {
    const rows = await ask({
      recipe: "large-functions",
      params: { min_lines: 39 },
      base: "main",
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      name: "grown",
      body_line_count: 40,
      measured: "body_line_count",
      base_value: 38,
    });
    expect(rows[0]).not.toHaveProperty("position_pct");
  });

  it("is null for a new function and for a name that a file has twice, there or now", async () => {
    const rows = await ask({
      recipe: "large-functions",
      params: ALL,
      base: "main",
    });
    const names = ["pair", "added", "twiceThenOnce", "onceThenTwice"];
    expect(pick(rows, names, "base_value")).toEqual([
      ["pair", 28],
      ["added", null],
      ["twiceThenOnce", null],
      ["onceThenTwice", null],
    ]);
  });

  it("gives the value of a file", async () => {
    const [row] = await ask({
      recipe: "files-largest",
      params: { row_limit: 1 },
      base: "main",
    });
    expect(row).toMatchObject({
      path: "src/sizes.ts",
      line_count: 475,
      base_value: 445,
    });
  });
});

describe("refusals", () => {
  const refused: [string, QueryRecipeArgs, string][] = [
    [
      "a recipe that measures nothing",
      { recipe: "env-var-audit", position: true },
      '"env-var-audit" measures nothing',
    ],
    ...[{ position: true }, { base: "main" }].map(
      (what): [string, QueryRecipeArgs, string] => [
        `a measured column that the recipe doesn't have (${Object.keys(what)[0]})`,
        { recipe: "wrong-column", ...what },
        'Recipe "wrong-column" has no column "sizee", but its `measure:` names it.',
      ],
    ),
    [
      "a base for coverage",
      { recipe: "files-by-coverage", base: "main" },
      "it reads coverage",
    ],
    [
      "a base for commits",
      { recipe: "churn-complexity", base: "main" },
      "it reads file_churn",
    ],
    [
      "a base with other settings",
      { recipe: "files-by-duplicated-tokens", base: "start" },
      "has other settings (clones), so the values can't be compared",
    ],
    [
      "an unknown ref",
      { recipe: "fan-in", base: "nowhere" },
      'codemap: --base: cannot resolve "nowhere"',
    ],
    [
      "a count without rows",
      { recipe: "fan-in", position: true, summary: true },
      "do not compose with summary",
    ],
    [
      "an unknown recipe",
      { recipe: "nothing-here", position: true },
      'unknown recipe "nothing-here"',
    ],
  ];
  for (const [what, args, message] of refused) {
    it(`refuses ${what}`, async () => {
      expect(await answerPreparedRecipe(args, root)).toMatchObject({
        ok: false,
        error: expect.stringContaining(message),
      });
    });
  }
});

it("refuses a base whose index lacks what the recipe reads", async () => {
  const plain = tempDir("codemap-measure-plain-");
  initGitRepository(plain);
  commitProjectFiles(plain, "base", {
    ".gitignore": ".codemap/\n",
    "src/a.ts": COPIED,
  });
  resetRuntimeForTest();
  await createCodemap({ root: plain });
  expect(
    await answerPreparedRecipe(
      { recipe: "files-by-duplicated-tokens", base: "main" },
      plain,
    ),
  ).toMatchObject({
    ok: false,
    error: expect.stringContaining(
      "no base value. Copied-code detection is off",
    ),
  });
});

describe("bundled recipes that measure", () => {
  const measuring = () =>
    listQueryRecipeCatalog().filter(
      ({ measure, source }) => measure !== undefined && source === "bundled",
    );

  it("tell their rows apart by the thing, never by a number", () => {
    expect(
      Object.fromEntries(
        measuring().map(({ id }) => [id, getQueryRecipeIdentity(id)]),
      ),
    ).toEqual({
      "churn-complexity": ["file_path", "parent_name", "symbol_name"],
      "exports-by-coverage": ["file_path", "name"],
      "fan-in": ["to_path"],
      "fan-out": ["from_path"],
      "files-by-coverage": ["file_path"],
      "files-by-duplicated-tokens": ["file_path"],
      "files-largest": ["path"],
      "functions-by-cognitive-complexity": ["file_path", "parent_name", "name"],
      "large-functions": ["file_path", "parent_name", "name"],
      "symbols-by-crap-score": ["file_path", "parent_name", "name"],
    });
  });

  it("add the same columns and change nothing else", async () => {
    writeProjectFiles(root, {
      "src/copy-a.ts": COPIED,
      "src/copy-b.ts": `import { total } from "./copy-a";\n${COPIED.replace("total", "sum")}export const both = total;\n`,
    });
    const cm = await createCodemap({ root });
    await cm.index({ mode: "full", quiet: true });
    const db = openDb();
    try {
      db.run(`INSERT INTO coverage (file_path, name, line_start, coverage_pct, hit_statements, total_statements)
        SELECT file_path, name, line_start, 50, 1, 2 FROM symbols WHERE kind = 'function'`);
    } finally {
      closeDb(db);
    }
    const recipes = measuring();
    expect(recipes).toHaveLength(10);
    for (const { id: recipe, params: declared = [] } of recipes) {
      const params = Object.fromEntries(
        declared.flatMap(({ name, no_limit }) =>
          no_limit === undefined ? [] : [[name, no_limit]],
        ),
      );
      const plain = await ask({ recipe, params });
      const placed = await ask({ recipe, params, position: true });
      expect([recipe, plain.length > 0]).toEqual([recipe, true]);
      expect(
        placed.map(
          ({ measured, position_pct, compared_with, ...row }) =>
            measured !== undefined &&
            position_pct !== undefined &&
            compared_with !== undefined &&
            row,
        ),
      ).toEqual(plain);
    }
  });
});

describe("command line, MCP and HTTP", () => {
  const args = {
    recipe: "large-functions",
    params: { min_lines: 28 },
    position: true,
    base: "main",
  };

  function cli(...more: string[]): string {
    const { exitCode, stdout, stderr } = Bun.spawnSync(
      [
        process.execPath,
        join(import.meta.dir, "..", "index.ts"),
        "query",
        ...more,
      ],
      { cwd: root, env: { ...fixtureGitEnv(), CODEMAP_ROOT: root } },
    );
    if (exitCode !== 0) throw new Error(`${stdout}${stderr}`);
    return stdout.toString();
  }

  async function overMcp(): Promise<Row[]> {
    const server = createMcpServer({ version: "0.0.0-test", root });
    const client = new Client({ name: "test-client", version: "0.0.0" });
    const [mine, theirs] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(theirs), client.connect(mine)]);
    try {
      const result = await client.callTool({
        name: "query_recipe",
        arguments: args,
      });
      return JSON.parse((result.content as Array<{ text: string }>)[0]!.text);
    } finally {
      await server.close();
    }
  }

  async function overHttp(): Promise<Row[]> {
    const { port } = http.address() as { port: number };
    const response = await fetch(`http://127.0.0.1:${port}/tool/query_recipe`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(args),
    });
    return (await response.json()) as Row[];
  }

  it("give the same rows", async () => {
    const recipe = ["--recipe", args.recipe, "--params", "min_lines=28"];
    const overCli = JSON.parse(
      cli(...recipe, "--position", "--base", "main", "--json"),
    ) as Row[];
    expect(
      pick(overCli, ["grown", "pair", "added"], "position_pct", "base_value"),
    ).toEqual([
      ["grown", expect.any(Number), 38],
      ["pair", expect.any(Number), 28],
      ["added", expect.any(Number), null],
    ]);
    expect(await overMcp()).toEqual(overCli);
    expect(await overHttp()).toEqual(overCli);
  }, 60_000);

  it("print SQL that gives the same rows when it is run", () => {
    const params = ["--params", "min_lines=28"];
    const sql = cli("--print-sql", args.recipe, "--position", ...params);
    expect(JSON.parse(cli("--json", sql))).toEqual(
      JSON.parse(
        cli("--json", "--recipe", args.recipe, "--position", ...params),
      ),
    );
  }, 60_000);
});
