import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";

import {
  commitProjectFiles,
  initGitRepository,
  writeProjectFiles,
} from "../test-helpers/git-repo";
import { serverClients } from "../test-helpers/server-clients";
import { tempDirs } from "../test-helpers/temp-dirs";

const CLI = join(import.meta.dir, "../index.ts");
const makeDir = tempDirs();
const { startMcp, startHttp } = serverClients();

type Files = Record<string, string>;
type Row = Record<string, unknown>;

function createProject(files: Files) {
  const root = realpathSync(makeDir("codemap-import-only-"));
  const write = (added: Files) => writeProjectFiles(root, added);
  write(files);
  const run = (...args: string[]) => {
    const { stdout, stderr } = spawnSync(
      process.execPath,
      [CLI, "--root", root, ...args],
      { encoding: "utf8" },
    );
    return { stdout, stderr };
  };
  const query = (...args: string[]) =>
    JSON.parse(run("query", "--json", ...args).stdout) as Row[];
  const names = (recipe: string) =>
    query("--recipe", recipe).map(({ name }) => name);
  const read = (path: string) => readFileSync(join(root, path), "utf8");
  return { root, write, run, query, names, read };
}

const LIB = `export function called() {}
export function renamed() {}
export function passedOn() {}
export function inWhole() {}
export function unused() {}
`;

describe("an import in a component file", () => {
  it("leads to the file like one in a .ts file, and chains go through it", () => {
    const { query, run } = createProject({
      "package.json": '{"workspaces":["packages/*"]}',
      "tsconfig.json": '{"compilerOptions":{"paths":{"@/*":["./src/*"]}}}',
      "packages/kit/package.json": '{"name":"@me/kit","exports":"./index.ts"}',
      "packages/kit/index.ts": "export const kit = 1;\n",
      "src/deep.ts": "export const deep = 1;\n",
      "src/B.svelte": '<script>import { deep } from "@/deep";</script>\n',
      "src/A.vue":
        '<script setup>\nimport B from "./B.svelte";\nimport { kit } from "@me/kit";\n</script>\n',
      "src/setup.ts": "export default {};\n",
      "src/Page.astro":
        '---\nimport A from "@/A.vue";\n---\n<script src="./setup.ts"></script>\n',
      "src/text.mdx": 'import Page from "./Page.astro"\n',
      "tests/a.test.ts": 'import A from "../src/A.vue";\ntest("a", () => A);\n',
    });
    expect(
      query("SELECT from_path, to_path FROM dependencies ORDER BY 1, 2").map(
        (row) => Object.values(row).join(" > "),
      ),
    ).toEqual([
      "src/A.vue > packages/kit/index.ts",
      "src/A.vue > src/B.svelte",
      "src/B.svelte > src/deep.ts",
      "src/Page.astro > src/A.vue",
      "src/Page.astro > src/setup.ts",
      "src/text.mdx > src/Page.astro",
      "tests/a.test.ts > src/A.vue",
    ]);
    expect(run("affected", "src/deep.ts").stdout).toContain("tests/a.test.ts");
  });

  it("leads `affected` to a test before there is an index", () => {
    const files = {
      "packages/kit/package.json": '{"name":"@me/kit","exports":"./dist/a.js"}',
      "packages/kit/src/other.ts": "export const other = 1;\n",
      "package.json": '{"workspaces":["packages/*"]}',
      "src/setup.ts": "export default {};\n",
      "src/A.vue": "<script src=./setup.ts></script>\n",
      "src/B.vue": '<script>import "@me/kit";</script>\n',
      "tests/a.test.ts": 'import "../src/A.vue";\ntest("a", () => {});\n',
      "tests/b.test.ts": 'import "../src/B.vue";\ntest("b", () => {});\n',
    };
    for (const [changed, test] of [
      ["src/setup.ts", "tests/a.test.ts"],
      ["packages/kit/src/other.ts", "tests/b.test.ts"],
    ] as const) {
      const { run } = createProject(files);
      expect(run("affected", changed).stdout).toContain(test);
      run("--full");
      expect(run("affected", changed).stdout).toContain(test);
    }
  });

  it("counts as a use of what it names", () => {
    const { names, query } = createProject({
      "lib.ts": LIB,
      "barrel.ts": 'export { passedOn } from "./lib";\n',
      "whole.ts": "export function member() {}\n",
      "old.ts":
        "/** @deprecated */\nexport function old() {}\n/** @deprecated */\nexport function older() {}\n",
      "older.ts": 'export { older } from "./old";\n',
      "A.vue":
        '<script setup>\nimport { called, renamed as other } from "./lib";\nimport { passedOn } from "./barrel";\nimport * as whole from "./whole";\nimport { old } from "./old";\nimport * as all from "./older";\n</script>\n',
    });
    expect(names("exported-functions-without-callers")).toEqual([
      "inWhole",
      "unused",
    ]);
    expect(names("unimported-exports")).toEqual(["inWhole", "unused"]);
    expect(query("--recipe", "unused-imports")).toEqual([]);
    expect(
      query("--recipe", "deprecated-symbols").map((row) => [
        row["name"],
        row["uses"],
        row["reason"],
        row["first_use"],
      ]),
    ).toEqual([
      ["old", 1, "used", "A.vue:5"],
      ["older", null, "unfollowed_import", null],
    ]);
  });

  it("is a use in `codemap changes`", () => {
    const { root, run, write } = createProject({
      "lib.ts": LIB,
      "A.vue":
        '<script setup>\nimport { called } from "./lib";\n</script>\n<template>{{ unused }}</template>\n',
      "B.vue": '<script setup>\nimport * as lib from "./lib";\n</script>\n',
      "user.ts":
        'import { called, unused } from "./lib";\ncalled();\nunused();\n',
      "gone.ts": 'import "./part";\n',
      "part.ts": "export {};\n",
      "C.vue": '<script>const part = "./part";</script>\n',
    });
    initGitRepository(root);
    commitProjectFiles(root, "base");
    write({
      "lib.ts": LIB.replace("called() {}", "called(a: string) { return a; }"),
      "user.ts": "export {};\n",
      "gone.ts": "export {};\n",
    });
    const facts = JSON.parse(run("changes", "--json").stdout);
    expect(facts.list[0]).toMatchObject({
      name: "called",
      used_in: { places: [{ file_path: "A.vue", line_start: 2 }] },
      possible_uses: { count: 1, first: [{ file_path: "B.vue" }] },
    });
    expect(
      facts.lost_last_use.map((row: Row) => [
        row["name"] ?? row["file_path"],
        row["possible_uses"],
      ]),
    ).toEqual([
      [
        "unused",
        [
          { file_path: "A.vue", line_start: 4 },
          { file_path: "B.vue", line_start: 2 },
        ],
      ],
      ["part.ts", []],
    ]);
  });
});

describe("commands that edit code", () => {
  const files = {
    "lib.ts":
      "/** @deprecated */\nexport function old() {}\nexport function now() {}\n",
    "user.ts": 'import { old } from "./lib";\nold();\n',
    "A.vue":
      '<script setup>\nimport { old } from "./lib";\n</script>\n<template>\n{{ old() }}\n</template>\n',
    "b.astro": '---\nimport { old as other } from "./lib";\n---\n',
  };
  const inComponents = [
    { file_path: "A.vue", line_start: 2 },
    { file_path: "A.vue", line_start: 5 },
    { file_path: "b.astro", line_start: 2 },
  ];

  it.each([
    ["rename", ["rename", "old", "newer"]],
    [
      "migrate-deprecated",
      [
        "apply",
        "migrate-deprecated",
        "--params",
        "symbol=old,replacement=now",
        "--force",
      ],
    ],
  ])("%s names the lines in a component file and leaves them", (_, args) => {
    const { read, run } = createProject(files);
    const { stdout } = run(...args, "--yes", "--json");
    expect(JSON.parse(stdout)).toMatchObject({
      applied: true,
      skipped_uses: inComponents,
    });
    expect(read("user.ts")).not.toContain("old");
    expect(read("A.vue")).toBe(files["A.vue"]);
    expect(read("b.astro")).toBe(files["b.astro"]);
  });

  it("migrate-import-source changes the source of an import there", () => {
    const { read, run } = createProject(files);
    run(
      "apply",
      "migrate-import-source",
      "--params",
      "old_source=./lib,new_source=./moved",
      "--yes",
    );
    expect(read("A.vue")).toBe(files["A.vue"].replace("./lib", "./moved"));
  });

  it("migrate-import-source finds the source of a statement over several lines", () => {
    const wrapped = {
      "lib.ts": "export const a = 1;\n",
      "A.vue": '<script>\nimport {\n  a,\n} from "./lib";\n</script>\n',
      "b.astro": '<script\n  src="./lib"\n></script>\n',
    };
    const { read, run } = createProject(wrapped);
    run(
      "apply",
      "migrate-import-source",
      "--params",
      "old_source=./lib,new_source=./moved",
      "--yes",
    );
    for (const file of ["A.vue", "b.astro"] as const) {
      expect(read(file)).toBe(wrapped[file].replace("./lib", "./moved"));
    }
  });
});

describe("a changed component file", () => {
  const importing = (name: string) =>
    `<script setup>\nimport { ${name} } from "./lib";\n</script>\n`;

  it("updates the index like any other", () => {
    const { names, write } = createProject({
      "lib.ts": "export const a = 1;\nexport const b = 1;\n",
      "A.vue": importing("a"),
    });
    expect(names("unimported-exports")).toEqual(["b"]);
    write({ "A.vue": importing("b") });
    expect(names("unimported-exports")).toEqual(["a"]);
  });

  it.each([
    ["mcp", startMcp],
    ["http", startHttp],
  ])("updates a running codemap %s", async (_, start) => {
    const { root, write } = createProject({
      "lib.ts": "export const a = 1;\n",
      "A.vue": importing("a"),
    });
    const ask = await start(root);
    const importers = () =>
      ask("query_recipe", {
        recipe: "importers-of-file",
        params: { target: "lib.ts" },
      });
    expect(await importers()).toContain('"names":"a"');
    write({ "A.vue": importing("b") });
    expect(await importers()).toContain('"names":"b"');
    write({ "New.svelte": importing("c") });
    expect(await importers()).toContain("New.svelte");
  });
});

it("only an `include` that leaves out component files makes a list unsafe", () => {
  const { run, write } = createProject({
    "lib.ts": LIB,
    "A.vue": '<script setup>import { called } from "./lib";</script>\n',
    "text.mdx": 'import { called } from "./lib"\n',
    "plain.mdx": "# No imports\n",
    "package.json": '{"dependencies":{"vue":"3"}}',
  });
  const messages = () =>
    ["unimported-exports", "package-mismatches"].map(
      (recipe) => run("query", "--json", "--recipe", recipe).stderr,
    );
  for (const message of messages()) expect(message).not.toContain("unsafe");
  write({
    ".codemap/config.json": '{"include":["**/*.{ts,json}"]}',
  });
  const [ofExports, ofPackages] = messages();
  expect(ofExports).toContain(
    "This list is unsafe: 1 .mdx file and 1 .vue file aren't read, so code that only they use is listed as unused. `include` in the Codemap config leaves them out.",
  );
  expect(ofPackages).toContain(
    "1 .mdx file and 1 .vue file aren't read, so a package that only they import is listed as not imported.",
  );
  write({ ".codemap/config.json": '{"include":["**/*.{ts,json,vue}"]}' });
  for (const message of messages()) {
    expect(message).toContain("This list is unsafe: 1 .mdx file isn't read");
  }
});
