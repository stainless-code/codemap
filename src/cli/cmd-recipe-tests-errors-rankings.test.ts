import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { fixtureGitEnv } from "../test-helpers/git-env";

const indexTs = join(import.meta.dir, "..", "index.ts");

let root: string;

function codemap(...args: string[]): string {
  const proc = Bun.spawnSync([process.execPath, indexTs, ...args], {
    cwd: root,
    env: { ...fixtureGitEnv(), CODEMAP_ROOT: root },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(
      `${args.join(" ")}: ${proc.stdout.toString()}${proc.stderr.toString()}`,
    );
  }
  return proc.stdout.toString();
}

function write(files: Record<string, string>): void {
  for (const [name, source] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), source);
  }
}

function recipe(id: string, params?: string): Record<string, unknown>[] {
  const rows = JSON.parse(
    codemap(
      "query",
      "--json",
      "--recipe",
      id,
      ...(params === undefined ? [] : ["--params", params]),
    ),
  ) as Record<string, unknown>[];
  return rows.map(({ actions: _actions, ...row }) => row);
}

const pick = (rows: Record<string, unknown>[], ...keys: string[]) =>
  rows.map((row) => keys.map((key) => row[key]));

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "codemap-recipes-")));
  write({ "package.json": "{}\n" });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("find-skipped-tests", () => {
  it("lists every way to skip or focus a test", () => {
    write({
      "src/a.test.ts": `import { describe, it, test } from "vitest";
const TITLE = "shared title";
describe.skipIf(process.platform === "win32")("posix only", () => {});
it.runIf(process.env.CI)("ci only", () => {});
test.fixme("broken", async () => {});
test.describe.skip("group", () => {});
it.concurrent.skip("parallel skip", () => {});
xit("old", () => {});
it.only(TITLE, () => {});
it.skipIf(!TITLE).each([1])("row %s", () => {});
it.skip.each([1])("each %s", () => {});
xdescribe("old group", () => {});
xtest("older", () => {});
test.describe.only("focused group", () => {});
test.todo("later");
test("runs", () => {
  test.skip(TITLE === "", "not supported");
  test.step("a step", async () => {});
});
test.describe.configure({ mode: "parallel" });
test.beforeEach("hook", () => {});
`,
    });
    codemap("--full");

    expect(
      pick(recipe("find-skipped-tests"), "line_start", "name", "status"),
    ).toEqual([
      [9, "TITLE", "only"],
      [14, "focused group", "only"],
      [5, "broken", "skipped"],
      [6, "group", "skipped"],
      [7, "parallel skip", "skipped"],
      [8, "old", "skipped"],
      [11, "each %s", "skipped"],
      [12, "old group", "skipped"],
      [13, "older", "skipped"],
      [15, "later", "todo"],
      [3, "posix only", "conditional"],
      [4, "ci only", "conditional"],
      [10, "row %s", "conditional"],
    ]);
  });

  it("records a computed title only where the file is clearly a test", () => {
    const computed = `const cases = [{ name: "one" }];
for (const c of cases) it(c.name, () => {});
`;
    write({
      "src/a.test.ts": computed,
      "src/b_spec.ts": computed,
      "src/c.e2e.ts": computed,
      "src/__tests__/d.ts": computed,
      "tests/e.ts": computed,
      "src/imports-vitest.ts": `import { it } from "vitest";\n${computed}`,
      "src/imports-playwright.ts": `import { test } from "@playwright/test";
const title = () => "one";
test(title(), () => {});
`,
      "src/router.ts": `export function route(test: any, context: any, key: string) {
  test(key, key);
  context(key, () => {});
  test.skip(key);
  test(key, function () {});
}
`,
    });
    codemap("--full");

    expect(pick(recipe("tests-by-file"), "file_path").flat().sort()).toEqual([
      "src/__tests__/d.ts",
      "src/a.test.ts",
      "src/b_spec.ts",
      "src/c.e2e.ts",
      "src/imports-playwright.ts",
      "src/imports-vitest.ts",
      "tests/e.ts",
    ]);
  });

  it("takes a modifier as enough for a computed title in a test file", () => {
    write({
      "src/a.test.ts": `import { it, test } from "vitest";
const TITLE = "shared title";
const runCase = () => {};
it.skip(TITLE, runCase);
it.todo(TITLE);
it.only(TITLE, runCase);
test.skip(TITLE, runCase);
test.todo(TITLE);
test("runs", () => {
  test.skip(TITLE === "", "not supported");
  test.fixme(TITLE === "");
  test.skip(true);
});
it(TITLE);
it(TITLE, runCase);
`,
    });
    codemap("--full");

    expect(pick(recipe("find-skipped-tests"), "line_start", "status")).toEqual([
      [6, "only"],
      [4, "skipped"],
      [7, "skipped"],
      [5, "todo"],
      [8, "todo"],
    ]);
  });
});

describe("find-swallowed-errors", () => {
  it("lists empty catches next to catches that only log", () => {
    write({
      "src/a.ts": `export function run(a: () => void, handle: (e: unknown) => void) {
  try { a(); } catch {}
  try { a(); } catch (e) { /* not important */ }
  try { a(); } catch (e) { console.error(e); }
  try { a(); } catch (e) { throw e; }
  try { a(); } catch (e) { handle(e); }
  try { a(); } finally {}
}
`,
    });
    codemap("--full");

    expect(
      pick(
        recipe("find-swallowed-errors"),
        "try_line_start",
        "catch_is_empty",
        "catch_logs_only",
      ),
    ).toEqual([
      [2, 1, 0],
      [3, 1, 0],
      [4, 0, 1],
    ]);
  });
});

describe("find-await-in-loop", () => {
  it("lists only awaits that a loop of the same function repeats", () => {
    write({
      "src/a.ts": `export async function run(items: any[], f: any) {
  for (const item of items) {
    await f.body(item);
  }
  for (const c of items) f.register(c, async () => { await f.callback(c); });
  for (const row of await f.list()) f.use(row);
  for (const key in await f.object()) f.use(key);
  for (let i = await f.start(); i < 2; i++) f.use(i);
  for (const a of items) for (const b of await f.children(a)) f.use(b);
  while (await f.more()) f.use(1);
  for (let i = 0; i < (await f.limit()); i++) f.use(i);
  for (const a of items) {
    f.use(async function () {
      for (const b of a) await f.own(b);
    });
    await f.after(a);
  }
  await f.outside();
}
`,
    });
    codemap("--full");

    expect(
      pick(recipe("find-await-in-loop"), "line_start", "awaited_callee_name"),
    ).toEqual([
      [3, "body"],
      [9, "children"],
      [10, "more"],
      [11, "limit"],
      [14, "own"],
      [16, "after"],
    ]);
  });
});

describe("files-largest", () => {
  it("lists code files only", () => {
    const long = "x\n".repeat(50);
    write({
      "src/a.ts": "export const a = 1;\n",
      "src/b.css": ".b {\n  color: red;\n}\n",
      "scripts/c.sh": "echo c\n",
      "README.md": long,
      "locales/en.json": long,
      "pnpm-lock.yaml": long,
      "notes.txt": long,
      ".yarn/releases/yarn-4.cjs": long,
    });
    codemap("--full");

    expect(pick(recipe("files-largest"), "path")).toEqual([
      ["src/b.css"],
      ["scripts/c.sh"],
      ["src/a.ts"],
    ]);
  });
});

describe("worst-covered-exports", () => {
  const source = (name: string) =>
    `export function ${name}() {\n  return 1;\n}\n`;
  const measured = (file: string, hits: number) => ({
    [file]: {
      path: file,
      statementMap: {
        "0": {
          start: { line: 2, column: 2 },
          end: { line: 2, column: 11 },
        },
      },
      s: { "0": hits },
    },
  });

  it("leaves out tests and files that the coverage report does not contain", () => {
    write({
      "src/a.ts": source("measured"),
      "src/b.ts": source("unmeasured"),
      "src/a.test.ts": source("inTestFile"),
      "src/__tests__/helpers.ts": source("testHelper"),
      "src/suite.ts": `import { it } from "vitest";\nit("x", () => {});\nexport function besideTests() {\n  return 1;\n}\n`,
      "coverage.json": JSON.stringify({
        ...measured("src/a.ts", 0),
        ...measured("src/a.test.ts", 0),
        ...measured("src/__tests__/helpers.ts", 0),
        ...measured("src/suite.ts", 0),
      }),
    });
    codemap("--full");

    expect(recipe("worst-covered-exports")).toEqual([]);

    codemap("ingest-coverage", "coverage.json");

    expect(
      pick(recipe("worst-covered-exports"), "name", "coverage_pct"),
    ).toEqual([["measured", 0]]);
  });
});

describe("large-functions", () => {
  const fn = (name: string, lines: number) =>
    `export function ${name}() {\n${"  work();\n".repeat(lines - 2)}}\n`;

  it("takes a size and a folder", () => {
    write({
      "src/big/a.ts": fn("sixty", 60) + fn("ten", 10),
      "src/other/b.ts": fn("seventy", 70),
    });
    codemap("--full");

    expect(pick(recipe("large-functions"), "name")).toEqual([
      ["seventy"],
      ["sixty"],
    ]);
    expect(
      pick(
        recipe("large-functions", "min_lines=10,path_prefix=src/big/"),
        "name",
      ),
    ).toEqual([["sixty"], ["ten"]]);
  });
});

describe("visibility-tags", () => {
  it("takes a tag and a folder", () => {
    write({
      "src/api/a.ts": `/** @internal */
export const hidden = 1;
/** @beta */
export const early = 2;
`,
      "src/other/b.ts": `/** @internal */
export const elsewhere = 3;
`,
    });
    codemap("--full");

    expect(pick(recipe("visibility-tags"), "name")).toEqual([
      ["hidden"],
      ["early"],
      ["elsewhere"],
    ]);
    expect(
      pick(recipe("visibility-tags", "visibility=internal"), "name"),
    ).toEqual([["hidden"], ["elsewhere"]]);
    expect(
      pick(
        recipe("visibility-tags", "visibility=internal,path_prefix=src/api/"),
        "name",
      ),
    ).toEqual([["hidden"]]);
  });
});
