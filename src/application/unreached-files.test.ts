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
import { introducedGate } from "../test-helpers/introduced-gate";
import type { Change } from "../test-helpers/introduced-gate";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";
import { tempDirs } from "../test-helpers/temp-dirs";

installCodemapTestTeardown();

const CLI = join(import.meta.dir, "../index.ts");
const makeDir = tempDirs();

type Files = Record<string, string>;
interface Row {
  file_path: string;
  line_count: number;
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
      "old/start.ts": 'run("./told.ts");\n',
      "README.md": "# Old\n\nRun `old/told.ts` or `old/noted.ts`.\n",
    });
    expect(rows.map((row) => [row.file_path, row.named_in])).toEqual([
      ["old/start.ts", null],
      ["old/noted.ts", "README.md:3"],
      ["old/told.ts", "old/start.ts:1"],
    ]);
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
    "web/next.config.ts": "export {};\n",
    "web/mdx-components.tsx": "export {};\n",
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
    "perf/bench.ts",
    "publicity/ad.ts",
    "shop/home.check.ts",
    "storybook/preview.ts",
    "ui/mdx-components.tsx",
  ];

  it("knows the entry files of frameworks, tools, packages and the config", () => {
    expect(pathsFor({ ...entries, ...emptyFiles(others) })).toEqual(others);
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
  ];

  it.each(reaching)("counts: %s", (_, files, named) => {
    const paths = pathsFor({ ...files, ...emptyFiles([named, "lost.ts"]) });
    expect(paths).toEqual(["lost.ts"]);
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

  it("is in the table file_mentions, for any SQL", async () => {
    const root = createProject({
      "app/page.tsx":
        'load("../lib/lost.ts");\n// ../lib/lost.ts\nload("../tests/lost.ts");\n',
      ...emptyFiles(["lib/lost.ts", "tests/lost.ts"]),
    });
    const sql = "SELECT * FROM file_mentions ORDER BY line_start";
    const mention = { path: "lib/lost.ts", named_in: "app/page.tsx" };
    const places = [
      { ...mention, line_start: 1, is_note: 0 },
      { ...mention, line_start: 2, is_note: 1 },
    ];
    expect(query(root, sql).rows as unknown[]).toEqual(places);
    expect(query(root, "--ephemeral", sql).rows as unknown[]).toEqual(places);
    const codemap = await createCodemap({ root });
    expect((await codemap.queryAsync(sql)).rows).toEqual(places);
    const [answer = ""] = await askMcp(root, "query", { sql });
    expect(JSON.parse(answer)).toEqual(places);
    const recipe = { recipe: "unreached-files" };
    const [listed = ""] = await askMcp(root, "query_recipe", recipe);
    expect(JSON.parse(listed)).toEqual([]);
    const http = await askHttp(root, "query_recipe", recipe);
    expect(JSON.parse(http.body)).toEqual([]);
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
});

describe("a gate on what a pull request adds", () => {
  const gate = { recipe: "unreached-files" };
  const before = {
    ...PAGE,
    "lib/used.ts": "export {};\n",
    "lib/named.ts": "export {};\n",
    "old/lost.ts": "export {};\n",
    "ci.yml": "run: tsx lib/named.ts\n",
  };
  const changes: [string, Partial<Change>, string[]][] = [
    ["a file that nothing uses", { after: { "new.ts": "" } }, ["new.ts"]],
    ["the last import", { after: { "app/page.tsx": "" } }, ["lib/used.ts"]],
    ["the last name", { after: { "ci.yml": "run: ls\n" } }, ["lib/named.ts"]],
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
