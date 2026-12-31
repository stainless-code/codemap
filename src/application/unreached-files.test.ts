import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { join } from "node:path";

import { createCodemap } from "../api";
import { askHttp, askMcp } from "../test-helpers/ask-server";
import {
  commitProjectFiles,
  gitRun,
  initGitRepository,
  writeProjectFiles,
} from "../test-helpers/git-repo";
import { introducedGate, runCli } from "../test-helpers/introduced-gate";
import type { Change } from "../test-helpers/introduced-gate";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";
import { tempDirs } from "../test-helpers/temp-dirs";
import { queryRows } from "./index-engine";
import { executeQuery } from "./query-engine";
import { createFileReader } from "./text-search-files";

installCodemapTestTeardown();

const CLI = join(import.meta.dir, "../index.ts");
const makeDir = tempDirs();

type Files = Record<string, string>;
interface Row {
  file_path: string;
  line_count: number;
  used: string;
  why: string;
  seen_at: string | null;
  unreached_importers: number;
  named_in: string | null;
}

function createProject(files: Files): string {
  const root = realpathSync(makeDir("codemap-unreached-"));
  writeProjectFiles(root, files);
  return root;
}

function query(root: string, ...args: string[]) {
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    [CLI, "--root", root, "query", "--json", ...args],
    { encoding: "utf8" },
  );
  expect(status, stderr || stdout).toBe(0);
  return { rows: JSON.parse(stdout) as Row[], stderr };
}

const ask = (root: string, params = "row_limit=-1") =>
  query(root, "--recipe", "unreached-files", "--params", params);
const listFor = (files: Files) => ask(createProject(files)).rows;
const pathsFor = (files: Files) =>
  listFor(files)
    .map(({ file_path }) => file_path)
    .sort();
const emptyFiles = (paths: readonly string[]): Files =>
  Object.fromEntries(paths.map((path) => [path, "export const a = 1;\n"]));

const PAGE = { "app/page.tsx": 'import "../lib/used";\n' };

describe("the list", () => {
  it("has a group that only imports itself, and nothing that a page uses", () => {
    const rows = listFor({
      ...PAGE,
      "lib/used.ts": 'export * from "./through";\n',
      "lib/through.ts": 'export const load = () => import("./lazy");\n',
      "lib/lazy.ts": 'import type { T } from "./type";\n',
      "lib/type.ts": "export type T = 1;\n",
      "old/a.ts": 'import "./b";\nimport "../lib/used";\n',
      "old/b.ts": 'import "./c";\n\n\n',
      "old/c.ts": 'import "./b";\n',
      "old/alone.ts": 'import "./alone";\n\n\n\n',
      "old/style.css": "a {}\n",
      "old/Card.vue": "<template />\n",
    });
    const row = (path: string, lines: number, importers: number): Row => ({
      file_path: path,
      line_count: lines,
      used: "no",
      why: "no_use_found",
      seen_at: null,
      unreached_importers: importers,
      named_in: null,
    });
    expect(rows).toEqual([
      row("old/alone.ts", 5, 0),
      row("old/a.ts", 3, 0),
      row("old/b.ts", 4, 2),
      row("old/c.ts", 2, 1),
    ]);
  });

  it("puts files that something names last, with the strongest place", () => {
    const rows = listFor({
      ...PAGE,
      "lib/used.ts": "// See ../old/noted.ts\nexport {};\n",
      "old/noted.ts": "export {};\n\n\n\n",
      "old/told.ts": "export {};\n",
      "old/start.ts": 'export const a = run("./told.ts");\n',
      "README.md": "# Old\n\nRun `old/told.ts` or `old/noted.ts`.\n",
    });
    expect(rows.map((row) => [row.file_path, row.named_in])).toEqual([
      ["old/start.ts", null],
      ["old/noted.ts", "README.md:3"],
      ["old/told.ts", "old/start.ts:1"],
    ]);
  });

  it("survives a name in a file that is nested too deeply to parse", () => {
    const deep = `${"[".repeat(100_000)}"./told.ts"${"]".repeat(100_000)};\n`;
    const { rows } = ask(
      createProject({ ...emptyFiles(["old/told.ts"]), "old/deep.ts": deep }),
    );
    expect(rows).toContainEqual({
      file_path: "old/told.ts",
      line_count: 2,
      used: "no",
      why: "no_use_found",
      seen_at: null,
      unreached_importers: 0,
      named_in: "old/deep.ts:1",
    });
  });

  it("takes a folder and a limit, and says what the limit cuts", () => {
    const root = createProject(
      emptyFiles(["a/one.ts", "a/two.ts", "b/three.ts"]),
    );
    const { rows, stderr } = ask(root, "path_prefix=a/,row_limit=1");
    expect(rows.map(({ file_path }) => file_path)).toEqual(["a/one.ts"]);
    expect(stderr).toContain("unreached-files shows 1 of 2 rows.");
  });

  it("leaves out a file with an ignore comment and what it imports", () => {
    const paths = pathsFor({
      "kept.ts": '// codemap-ignore-file unreached-files\nimport "./helper";\n',
      "helper.ts": "export {};\n",
      "lost.ts": "// codemap-ignore-next-line unreached-files\nexport {};\n",
    });
    expect(paths).toEqual(["lost.ts"]);
  });
});

describe("where a chain starts", () => {
  const entries = {
    "app/route.ts": "export {};\n",
    "build.config.mts": "export {};\n",
    ".prettierrc.js": "export {};\n",
    ".storybook/preview.ts": "export {};\n",
    "gulpfile.js": "export {};\n",
    "Gruntfile.js": "export {};\n",
    "vitest.workspace.ts": "export {};\n",
    "perf/sort.bench.ts": "export {};\n",
    "__checks__/shop/home.check.ts": "export {};\n",
    "site/package.json": '{"dependencies":{"nextra":"4.0.0"}}',
    "site/content/_meta.ts": "export {};\n",
    "docs/package.json": '{"dependencies":{"next":"16.0.0"}}',
    "web/package.json": "{}",
    "web/next.config.ts": "export {};\n",
    "web/mdx-components.tsx": "export {};\n",
    "site/vite.config.ts": "export {};\n",
    "site/src/eslint.config.mjs": "export {};\n",
    "site/src/oxlint.config.ts": "export {};\n",
    "site/src/prettier.config.mjs": "export {};\n",
    "site/src/stylelint.config.mjs": "export {};\n",
    "site/src/lint-staged.config.mjs": "export {};\n",
    "blog/astro.config.mjs": "export {};\n",
    "blog/package.json": "{}",
    "blog/src/content.config.ts": "export {};\n",
    "src/a.test.ts": "export {};\n",
    "tests/helper.ts": "export {};\n",
    "types/global.d.ts": "export {};\n",
    "web/public/sw.js": "export {};\n",
    "pkg/package.json": '{"name":"pkg","exports":{"./*":"./code/*.ts"}}',
    "pkg/code/main.ts": "export {};\n",
    "jobs/nightly.ts": "export {};\n",
    "ui/Card.vue": '<script setup>import "./card";</script>\n',
    "ui/card.ts": "export {};\n",
    ".codemap/config.json": '{"entryFiles":["jobs/**"]}',
  };
  const others = [
    "config.ts",
    "docs/_meta.ts",
    "docs/lib/seo.config.ts",
    "docs/src/content.config.ts",
    "perf/bench.ts",
    "publicity/ad.ts",
    "shop/home.check.ts",
    "storybook/preview.ts",
    "ui/mdx-components.tsx",
  ];

  it("knows the entry files of frameworks, tools, packages and the config", () => {
    expect(pathsFor({ ...entries, ...emptyFiles(others) })).toEqual(others);
  });

  it("takes every config file when the index has no package.json", () => {
    const paths = pathsFor(emptyFiles(["app/vite.config.ts", "app/lost.ts"]));
    expect(paths).toEqual(["app/lost.ts"]);
  });
});

describe("a name in another file", () => {
  const UI = { "packages/ui/package.json": '{"name":"ui"}' };
  const reaching: [string, Files, string][] = [
    [
      "a script of a package.json",
      { "tools/package.json": '{"scripts":{"go":"tsx run/go.ts --fast"}}' },
      "tools/run/go.ts",
    ],
    [
      "the built file of a source",
      { "api/package.json": '{"scripts":{"start":"node dist/main"}}' },
      "api/src/main.ts",
    ],
    [
      "the root of the project",
      { ".github/workflows/ci.yml": "run: node ./scripts/release.mjs\n" },
      "scripts/release.mjs",
    ],
    [
      "the end of a path, in a workflow",
      { ...UI, ".github/workflows/ci.yml": "run: node scripts/count.mjs\n" },
      "packages/ui/scripts/count.mjs",
    ],
    [
      "a file name alone, in a workflow",
      { ...UI, ".github/workflows/ci.yml": "run: tsx pull-images.ts a\n" },
      "packages/ui/pull-images.ts",
    ],
    [
      "a string in code",
      { "app/page.tsx": 'new Worker("./jobs/worker.js");\n' },
      "app/jobs/worker.ts",
    ],
    [
      "a name of several words in code",
      { "app/page.tsx": 'load("risk-reporter");\n' },
      "lib/risk-reporter.ts",
    ],
    [
      "a path through an alias",
      { "app/page.tsx": 'load("@site/widgets/Card");\n' },
      "docs/widgets/Card.tsx",
    ],
    ...["import H from ", "export * from ", "const h = () => import("].map(
      (start): [string, Files, string] => [
        `a folder through an alias, after ${start}`,
        {
          "app/page.tsx": `${start}"@site/src/parts/Home"${start.endsWith("(") ? ")" : ""};\n`,
        },
        "docs/src/parts/Home/index.tsx",
      ],
    ),
    [
      "a path with a variable",
      { "app/page.tsx": "import(`../langs/${lang}.ts`);\n" },
      "langs/de.ts",
    ],
    [
      "a folder with a variable",
      { "app/page.tsx": "import(`../langs/${lang}`);\n" },
      "langs/de.ts",
    ],
    [
      "a component",
      { "ui/Card.vue": '<script setup>load("./card-data.ts")</script>\n' },
      "ui/card-data.ts",
    ],
    [
      "a command after ! in a workflow",
      { "ci.yml": "run: if ! node scripts/check.mjs; then exit 1; fi\n" },
      "scripts/check.mjs",
    ],
    [
      "a command after ! in a quoted script",
      { "package.json": '{"scripts":{"go":"! ./run.ts"}}' },
      "run.ts",
    ],
    ["a YAML tag", { "a.yml": "file: !include ./run.ts\n" }, "run.ts"],
    ["a YAML tag alone", { "a.yml": "file: !./run.ts\n" }, "run.ts"],
    [
      "a file after !! and a loader",
      { "app/page.ts": 'require("!!raw-loader!./text.ts");\n' },
      "app/text.ts",
    ],
    [
      "a file after a loader",
      { "app/page.ts": 'require("style-loader!./text.ts");\n' },
      "app/text.ts",
    ],
    [
      "a file after ! and a loader",
      { "app/page.ts": 'require("!other-loader?a!./text.ts");\n' },
      "app/text.ts",
    ],
    [
      "a loader of the project after !",
      { "app/page.ts": 'require("!./load.ts?a!other");\n' },
      "app/load.ts",
    ],
  ];

  it.each(reaching)("counts: %s", (_, files, named) => {
    const paths = pathsFor({ ...files, ...emptyFiles([named, "lost.ts"]) });
    expect(paths).toEqual(["lost.ts"]);
  });

  it.each<[string, Files]>([
    ["files of a package.json", { "package.json": '{"files":["!./run.ts"]}' }],
    ["a config", { "a.config.js": "x(['src', '!run.ts']);\n" }],
    ["a quoted text in YAML", { "a.yml": 'paths:\n  - "!**/lib/run.ts"\n' }],
    ["a path with a variable", { "a.config.js": "x(`!./lib/${name}.ts`);\n" }],
  ])("doesn't count a path after ! in %s", (_, files) => {
    const paths = pathsFor({
      ...files,
      ...emptyFiles(["run.ts", "lib/run.ts"]),
    });
    expect(paths).toEqual(expect.arrayContaining(["lib/run.ts", "run.ts"]));
  });

  it("leads on to what the named file imports", () => {
    const paths = pathsFor({
      "package.json": '{"scripts":{"go":"node run.mjs"}}',
      "run.mjs": 'import "./step.mjs";\nspawn("./child.mjs");\n',
      "step.mjs": "export {};\n",
      "child.mjs": "export {};\n",
      "lost.ts": "export {};\n",
    });
    expect(paths).toEqual(["lost.ts"]);
  });

  const uses: [string, Files][] = [
    [
      "after an address in a string",
      { "app/page.tsx": 'get("http://a.b"); load("../lib/lost.ts");\n' },
    ],
    [
      "after // in a string",
      { "app/page.tsx": "f('a // b', \"../lib/lost.ts\");\n" },
    ],
    [
      "after /* in a string",
      { "app/page.tsx": 'f("src/* ", "../lib/lost.ts", " */");\n' },
    ],
    [
      "in a text that looks like a comment",
      { "app/page.tsx": 'const a = `\n// "../lib/lost.ts"\n`;\n' },
    ],
    [
      "in a private field",
      { "app/page.tsx": 'class A {\n  #file = "../lib/lost.ts";\n}\n' },
    ],
    [
      "in code that can't be parsed",
      { "app/page.ts": "const a = <p>// ../lib/lost.ts</p>;\n" },
    ],
    [
      "as a type in a comment",
      {
        "app/page.js":
          'const a = /** @type {import("../lib/lost").A} */ (b);\n',
      },
    ],
    [
      "as a reference in a comment",
      { "app/page.ts": '/// <reference path="../lib/lost.ts" />\n' },
    ],
    [
      "as the environment of a test",
      { "app/a.test.ts": "// @vitest-environment ../lib/lost.ts\n" },
    ],
    ["after a mark in a script", { "a.sh": 'x "<!--" lib/lost.ts "-->"\n' }],
    ["after a colour", { "a.yml": "run: x --c #fff lib/lost.ts\n" }],
    ["after # in a path", { "a.yml": "run: x a#b lib/lost.ts\n" }],
    ["after # in a string", { "a.sh": 'x "a # b" lib/lost.ts\n' }],
    ["in a string with #", { "a.sh": 'x "a # lib/lost.ts"\n' }],
    [
      "after a quote in a string",
      { "a.json": '{"go": "x \\" # lib/lost.ts"}\n' },
    ],
    ["after an address", { "a.yml": "run: get https://a.b lib/lost.ts\n" }],
    ["after a pattern", { "a.yml": "run: x /**/*.md lib/lost.ts a/**/b\n" }],
    [
      "in the first line of a script",
      { run: "#!/usr/bin/env -S x lib/lost.ts\n" },
    ],
    ["at a time", { crontab: "* * * * * x lib/lost.ts\n" }],
  ];

  it.each(uses)("counts %s", (_, files) => {
    expect(pathsFor({ ...files, ...emptyFiles(["lib/lost.ts"]) })).toEqual([]);
  });

  const comments: [string, Files][] = [
    ["code", { "app/page.tsx": "foo(); // see ../lib/lost.ts\n" }],
    ["code, with /*", { "app/page.tsx": "foo(); /* ../lib/lost.ts */\n" }],
    [
      "code, over two lines",
      { "app/page.tsx": "foo(); /* see\n  ../lib/lost.ts */\n" },
    ],
    [
      "code with an address",
      { "app/page.js": 'get("http://a.b"); // ../lib/lost.ts\n' },
    ],
    ["code with elements", { "app/page.js": "<a />; // ../lib/lost.ts\n" }],
    [
      "code of a component",
      { "app/A.vue": "<script>\nfoo(); // ../lib/lost.ts\n</script>\n" },
    ],
    [
      "elements of a component",
      {
        "app/A.vue": "<template>\n<p /> <!-- ../lib/lost.ts -->\n</template>\n",
      },
    ],
    ["a page", { "a.html": "<p>\n</p> <!-- lib/lost.ts -->\n" }],
    ["a command", { "a.yml": "run: ls # tsx lib/lost.ts\n" }],
    ["a command with quotes", { "a.sh": "ls 'a' \"b\" # lib/lost.ts\n" }],
    ["a setting", { "a.jsonc": '{ "a": "b", // lib/lost.ts\n}\n' }],
    ["a rule", { "a.css": "a {} /* see\n * lib/lost.ts */\n" }],
    ["nothing", { "a.sh": "#tsx lib/lost.ts\n" }],
  ];

  it.each(comments)("doesn't count a comment after %s", (_, files) => {
    const rows = listFor({ ...files, ...emptyFiles(["lib/lost.ts"]) });
    expect(rows).toMatchObject([
      { file_path: "lib/lost.ts", named_in: expect.any(String) },
    ]);
  });

  it.each([
    ["Git", true],
    ["a folder", false],
  ])(
    "counts in files that the config leaves out of the index, in %s",
    (_, hasGit) => {
      const root = createProject({
        ".codemap/config.json":
          '{"include":["lib/**","tools/**"],"excludeDirNames":["tools","dist"]}',
        "ci/run.mjs": 'import "../lib/a";\n',
        "tools/run.mjs": 'import "../lib/b";\n',
        "dist/run.mjs": 'import "../lib/lost";\n',
        ".gitignore": "dist\n",
        ...emptyFiles(["lib/a.ts", "lib/b.ts", "lib/lost.ts"]),
      });
      if (hasGit) initGitRepository(root);
      const paths = ask(root).rows.map(({ file_path }) => file_path);
      expect(paths).toEqual(["lib/lost.ts"]);
    },
  );

  const TWO = ["one/tool.ts", "two/tool.ts"];
  const others: [string, Files, string[]][] = [
    [
      "a comment",
      { "app/page.tsx": "/**\n * lib/lost.ts\n */\nexport {};\n" },
      ["lib/lost.ts"],
    ],
    [
      "a document",
      { "docs/start.mdx": "Run `lib/lost.ts`.\n" },
      ["lib/lost.ts"],
    ],
    [
      "the saved list of a tool",
      {
        ".lint-baseline.json": '["lib/lost.ts"]',
        "app.js.map": '{"sources":["lib/lost.ts"]}',
        "tsconfig.tsbuildinfo": '{"files":["lib/lost.ts"]}',
        "eslint-suppressions.json": '{"lib/lost.ts":{}}',
        "app/page.snap": "lib/lost.ts",
        ".codemap/surfaces/review.json": '{"file_path":"lib/lost.ts"}',
      },
      ["lib/lost.ts"],
    ],
    [
      "a file of more than 1 MB",
      { "map.json": `["lib/lost.ts"${" ".repeat(1_000_000)}]` },
      ["lib/lost.ts"],
    ],
    [
      "a name that several files have",
      {
        "ci.yml": "run: tsx tool.ts\n",
        "one/package.json": '{"name":"one"}',
        "two/package.json": '{"name":"two"}',
      },
      TWO,
    ],
    [
      "a path of another file, seen from the root",
      {
        ".github/workflows/ci.yml": "run: tsx lib/tool.ts\n",
        ...emptyFiles(["lib/tool.ts"]),
      },
      ["packages/ui/lib/tool.ts"],
    ],
    [
      "words of another package",
      { ...UI, "ci.yml": 'name: "far-tool"\n' },
      ["packages/ui/far-tool.ts"],
    ],
    [
      "a path that is all variables",
      { "app/page.tsx": "import(`${folder}/${name}.ts`);\n" },
      ["app/lost.ts"],
    ],
    [
      "an import through an alias that leads elsewhere",
      {
        "tsconfig.json":
          '{"compilerOptions":{"paths":{"@app/ui/*":["./lib/*"]}}}',
        "app/page.tsx": 'import "@app/ui/button";\n',
        "lib/button.ts": "export {};\n",
      },
      ["old/ui/button.ts"],
    ],
    [
      "a closing tag",
      { "app/page.tsx": "export default () => <button></button>;\n" },
      ["app/button.tsx"],
    ],
    ["one plain word", { "app/page.tsx": 'load("lost");\n' }, ["lib/lost.ts"]],
    [
      "an address with a variable",
      { "app/page.tsx": "fetch(`/lib/${id}`);\nfetch(`lib/${id}`);\n" },
      ["lib/lost.ts"],
    ],
    [
      "an import of another file",
      {
        "one/package.json": '{"name":"one"}',
        "one/app/page.tsx": 'import "../lib/tool";\n',
        "one/lib/tool.ts": "export {};\n",
      },
      ["two/lib/tool.ts"],
    ],
    [
      "code of another package",
      {
        "one/package.json": '{"name":"one"}',
        "one/app/page.tsx": 'load("lib/far-tool.ts");\n',
      },
      ["two/lib/far-tool.ts"],
    ],
  ];

  it.each(others)("doesn't count: %s", (_, files, unreached) => {
    expect(pathsFor({ ...files, ...emptyFiles(unreached) })).toEqual(unreached);
  });

  it("follows a variable in every template string, and lists each place once", () => {
    const files = {
      "app/page.tsx":
        "// import(`../langs/${a}`)\nimport(`../langs/${a}`);\nimport(`../langs/${b}`);\nimport(`../tours/${a}/index.ts`);\n",
      ...emptyFiles(["langs/de.ts", "langs/old/en.ts", "tours/a/index.ts"]),
      ...emptyFiles(["tours/a/b/index.ts", "tours/a.ts"]),
    };
    const places = query(
      createProject(files),
      "SELECT path, line_start, is_note FROM file_mentions ORDER BY line_start",
    ).rows as unknown[];
    expect(places).toEqual([
      { path: "langs/de.ts", line_start: 1, is_note: 1 },
      { path: "langs/de.ts", line_start: 2, is_note: 0 },
      { path: "tours/a/index.ts", line_start: 4, is_note: 0 },
    ]);
  });

  it("doesn't read a file that is too big for it", () => {
    const read = createFileReader(createProject({ "a.txt": "12345" }), 4);
    expect(read("a.txt")).toEqual({ problem: "too_big" });
  });

  it("stays fast with many template strings that many files fit", () => {
    const names = Array.from({ length: 2000 }, (_, i) => `langs/l${i}.ts`);
    const root = createProject({
      "app/page.tsx": "import(`../langs/${lang}.ts`);\n".repeat(2000),
      ...emptyFiles([...names, "lost.ts"]),
    });
    query(root, "SELECT 1");
    const start = performance.now();
    const { rows } = ask(root);
    expect(rows.map(({ file_path }) => file_path)).toEqual(["lost.ts"]);
    expect(performance.now() - start).toBeLessThan(10_000);
  });

  describe("in the table file_mentions", () => {
    const mention = { path: "lib/lost.ts", named_in: "app/page.tsx" };
    const places = [
      { ...mention, line_start: 1, is_note: 0 },
      { ...mention, line_start: 2, is_note: 1 },
    ];
    const project = () =>
      createProject({
        "app/page.tsx":
          'load("../lib/lost.ts");\n// ../lib/lost.ts\nload("../tests/lost.ts");\n',
        ...emptyFiles(["lib/lost.ts", "tests/lost.ts"]),
      });
    const sql =
      "SELECT path, named_in, line_start, is_note FROM file_mentions ORDER BY line_start";
    const inCapitals = sql.toUpperCase();
    const recipe = { recipe: "unreached-files" };
    const batch = { statements: ["SELECT 1 AS one", sql, inCapitals] };
    const batchRows = [[{ one: 1 }], places, places];

    it("for any SQL, in small and capital letters", () => {
      const root = project();
      for (const text of [sql, inCapitals]) {
        expect(query(root, text).rows as unknown[]).toEqual(places);
        expect(query(root, "--ephemeral", text).rows as unknown[]).toEqual(
          places,
        );
      }
    });

    it("for query batch", () => {
      const { stdout } = spawnSync(
        process.execPath,
        [CLI, "--root", project(), "query", "batch", "--stdin"],
        { encoding: "utf8", input: JSON.stringify(batch.statements) },
      );
      expect(JSON.parse(stdout)).toEqual(batchRows);
    });

    it("for a baseline", () => {
      const root = project();
      runCli(root, "query", "--save-baseline=places", sql);
      expect(
        JSON.parse(
          runCli(root, "query", "--json", "--baseline=places", inCapitals),
        ),
      ).toMatchObject({ added: [], removed: [], current_row_count: 2 });
    });

    it("over MCP and HTTP", async () => {
      const root = project();
      const asked: [string, object, unknown][] = [
        ["query", { sql }, places],
        ["query_batch", batch, batchRows],
        ["query_recipe", recipe, []],
      ];
      for (const [tool, args, rows] of asked) {
        const [answer = ""] = await askMcp(root, tool, args);
        expect(JSON.parse(answer), tool).toEqual(rows);
        const http = await askHttp(root, tool, args);
        expect(JSON.parse(http.body), tool).toEqual(rows);
      }
    });

    it.each([false, true])(
      "in the library, ephemeral: %s",
      async (ephemeral) => {
        const codemap = await createCodemap({ root: project(), ephemeral });
        expect((await codemap.queryAsync(sql)).rows).toEqual(places);
        expect((await codemap.queryAsync(inCapitals)).rows).toEqual(places);
        expect(codemap.query(sql)).toEqual(places);
        expect(queryRows(sql)).toEqual(places);
        expect(executeQuery({ sql, root: codemap.root })).toEqual(places);
        expect(codemap.query("SELECT name FROM temp.sqlite_schema")).toEqual(
          [],
        );
      },
    );
  });
});

describe("notes", () => {
  const migrations = (count: number) =>
    emptyFiles([
      ...Array.from({ length: 30 }, (_, i) => `tests/${i}.ts`),
      ...Array.from(
        { length: count },
        (_, i) => `db/migrations/v${i % 4 && 1}/${i}.ts`,
      ),
    ]);
  const NOTE =
    '10 of 12 rows are in db/migrations/. If something loads the files there by their folder, add "db/migrations/**" to `entryFiles` in the Codemap config. Then they and what they import count as reached.';

  it("names a folder with more than half of the rows, and the setting", () => {
    const root = createProject({
      ...migrations(10),
      ...emptyFiles(["db/old.ts", "lost.ts"]),
      ...PAGE,
      "lib/used.ts": "export {};\n",
    });
    expect(ask(root, "row_limit=1").stderr).toContain(NOTE);
    expect(ask(root, "path_prefix=db/migrations/").stderr).not.toContain(
      "rows are in",
    );
    writeProjectFiles(root, {
      ".codemap/config.json": '{"entryFiles":["db/migrations/**"]}',
    });
    const { rows, stderr } = ask(root);
    expect(rows).toHaveLength(2);
    expect(stderr).not.toContain("rows are in");
  });

  it.each([
    ["few rows", migrations(9)],
    [
      "a folder with most files of the project",
      emptyFiles([
        ...Array.from({ length: 10 }, (_, i) => `db/${i}.ts`),
        "a.test.ts",
      ]),
    ],
    [
      "a folder of which most files are reached",
      {
        ...migrations(10),
        "db/migrations/index.test.ts": Array.from(
          { length: 12 },
          (_, i) => `import "./used/${i}";\n`,
        ).join(""),
        ...emptyFiles(
          Array.from({ length: 12 }, (_, i) => `db/migrations/used/${i}.ts`),
        ),
      },
    ],
    [
      "folders with half of the rows",
      {
        ...migrations(10),
        ...emptyFiles(Array.from({ length: 10 }, (_, i) => `lib/l${i}.ts`)),
      },
    ],
  ] as [string, Files][])("names none for %s", (_, files) => {
    expect(ask(createProject(files)).stderr).not.toContain("rows are in");
  });

  it("says when aliases, the config or the checkout make the list unsafe", () => {
    const root = createProject({
      "app/page.tsx": 'import "@/lib/a";\n',
      "lib/a.ts": "export {};\n",
      "extra/b.ts": 'import "../lib/a";\n',
      ".codemap/config.json": '{"entryFiles":["gone/**"]}',
    });
    expect(ask(root).stderr).toContain(
      "1 import through an alias can't be followed to the source",
    );
    expect(ask(root).stderr).toContain(
      'The "entryFiles" pattern "gone/**" matches no indexed file.',
    );
    expect(ask(root).stderr).not.toContain("checked out");

    initGitRepository(root);
    commitProjectFiles(root, "all", { "extra/note.md": "# Note\n" });
    gitRun(root, "sparse-checkout", "set", "app", "lib", ".codemap");
    expect(ask(root).stderr).toContain(
      "This list is unsafe: 1 code file isn't checked out (`git sparse-checkout`), so code that only they use is listed as unused.",
    );
  });

  it("says that files aren't checked out where they would count", () => {
    const root = createProject({
      ".codemap/config.json": '{"include":["lib/**"]}',
      ...emptyFiles(["lib/a.ts", "extra/b.ts"]),
    });
    initGitRepository(root);
    commitProjectFiles(root, "all", {});
    gitRun(root, "sparse-checkout", "set", "lib", ".codemap");
    expect(ask(root).stderr).toContain("1 code file isn't checked out");
    const { stderr } = query(root, "--recipe", "unimported-exports");
    expect(stderr).not.toContain("checked out");
  });
});

describe("a gate on what a pull request adds", () => {
  const gate = { recipe: "unreached-files" };
  const before = {
    ...PAGE,
    "lib/used.ts": "export {};\n",
    "lib/named.ts": "export {};\n",
    "old/lost.ts": "export {};\n",
    "ci.yml": "run: tsx lib/named.ts\n",
    "lib/started.ts": "export {};\n",
    "start.bat": "tsx lib/started.ts\n",
  };
  const changes: [string, Partial<Change>, string[]][] = [
    ["a file that nothing uses", { after: { "new.ts": "" } }, ["new.ts"]],
    ["the last import", { after: { "app/page.tsx": "" } }, ["lib/used.ts"]],
    ["the last name", { after: { "ci.yml": "run: ls\n" } }, ["lib/named.ts"]],
    [
      "the last name in a file outside the index",
      { after: { "start.bat": "" } },
      ["lib/started.ts"],
    ],
    [
      "a file with its use",
      { after: { "new.ts": "", "ci.yml": "run: tsx lib/named.ts new.ts\n" } },
      [],
    ],
  ];

  it.each(changes)("%s", (_, change, found) => {
    const root = createProject({});
    const { rows } = introducedGate(root, gate, { before, ...change });
    expect(rows.map(({ file_path }) => file_path)).toEqual(found);
  });
});
