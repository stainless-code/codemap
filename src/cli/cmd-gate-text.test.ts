import { expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  commitProjectFiles,
  gitRun,
  initGitRepository,
  writeProjectFiles,
} from "../test-helpers/git-repo";
import { writeProjectRecipe } from "../test-helpers/project-recipe";
import { tempDirs } from "../test-helpers/temp-dirs";
import { TEXT_FILES, writeTextProject } from "../test-helpers/text-project";

const makeDir = tempDirs();
const CLI = join(import.meta.dir, "..", "index.ts");
const CONFIG = ".codemap/config.json";
const BINARY = "Not searched: 1 binary file.";

const textGate = (name: string, params: object, settings: object = {}) => ({
  name,
  recipe: "find-text",
  params,
  scope: "introduced",
  level: "error",
  max: 0,
  ...settings,
});
const storage = textGate("storage", {
  text: "localStorage",
  outside: "src/data",
  code_only: true,
});

function project(...gates: object[]): string {
  const root = makeDir("codemap-gate-text-");
  writeTextProject(root);
  commitProjectFiles(root, "gates", { [CONFIG]: JSON.stringify({ gates }) });
  gitRun(root, "switch", "-q", "-c", "change");
  return root;
}

function codemap(root: string, ...args: string[]) {
  const { exitCode, stdout, stderr } = Bun.spawnSync(
    [process.execPath, CLI, "--root", root, ...args],
    { cwd: root, env: { ...process.env } },
  );
  if (stdout.length === 0) throw new Error(stderr.toString());
  return { code: exitCode, answer: JSON.parse(stdout.toString()) };
}

interface Row {
  file_path: string;
  line_start: number;
}
interface Gate {
  name: string;
  warnings?: string[];
  rows: Row[];
}

function gateAtBase(root: string) {
  const { code, answer } = codemap(root, "gate", "--base", "main", "--json");
  expect(answer.error).toBeUndefined();
  const gates: Gate[] = answer.gates;
  return {
    code,
    changes: answer.changes,
    warnings: gates.flatMap(({ warnings = [] }) => warnings),
    found: gates.map(({ name, rows }) => [
      name,
      ...rows.map((row) => `${row.file_path}:${row.line_start}`),
    ]),
  };
}

it("counts the lines that aren't in the base commit, whose files it searches", () => {
  const root = project(storage);
  expect(gateAtBase(root)).toMatchObject({ code: 0, found: [["storage"]] });

  writeProjectFiles(root, {
    "src/a.ts": `// moved\n\n${TEXT_FILES["src/a.ts"]}`,
    "src/data/more.ts": "localStorage.key(0);\n",
    "src/a.test.ts": `${TEXT_FILES["src/a.test.ts"]}localStorage.key(0);\n`,
    "src/new.ts": "export const x = 1;\nlocalStorage.key(0);\n",
  });
  expect(gateAtBase(root)).toMatchObject({
    code: 1,
    found: [["storage", "src/new.ts:2"]],
  });
  commitProjectFiles(root, "head");
  expect(gateAtBase(root)).toMatchObject({
    code: 1,
    found: [["storage", "src/new.ts:2"]],
  });
});

it.each([
  ["that it makes itself", undefined],
  ["that `changes` made", {}],
  ["that `changes` made without the gate", { gates: [] }],
])("searches files that aren't indexed in a base %s", (_, overrides) => {
  const root = makeDir("codemap-gate-text-");
  initGitRepository(root);
  commitProjectFiles(root, "base", {
    ".gitignore": ".codemap/*\n!.codemap/config.json\n",
    [CONFIG]: JSON.stringify({ gates: [textGate("word", { text: "needle" })] }),
    "notes.txt": "needle\n",
    ".hidden/notes.txt": "needle\n",
  });
  gitRun(root, "switch", "-q", "-c", "change");
  writeProjectFiles(root, { "new.txt": "needle\n" });
  if (overrides !== undefined) {
    const config = readFileSync(join(root, CONFIG), "utf8");
    writeProjectFiles(root, {
      [CONFIG]: JSON.stringify({ ...JSON.parse(config), ...overrides }),
    });
    codemap(root, "changes", "--base", "main", "--json");
    writeProjectFiles(root, { [CONFIG]: config });
  }
  for (const turn of ["first", "again"]) {
    expect([turn, gateAtBase(root).found]).toEqual([
      turn,
      [["word", "new.txt:1"]],
    ]);
  }
});

it("counts all lines without a scope", () => {
  const root = project({ ...storage, scope: "all", max: 3 });
  const { code, answer } = codemap(root, "gate", "--json");
  expect([code, answer.gates[0].count]).toEqual([0, 3]);
});

it("says what wasn't searched, also at the base", () => {
  const root = project(storage);
  expect(gateAtBase(root).warnings).toEqual([
    "Functions are unknown in .vue files.",
    BINARY,
  ]);
  writeProjectFiles(root, { "second.bin": "\0" });
  expect(gateAtBase(root).warnings).toEqual([
    "Functions are unknown in .vue files.",
    "Not searched: 2 binary files.",
    `At the merge base: ${BINARY}`,
  ]);
});

it("searches a folder that the base doesn't have", () => {
  const root = project(
    textGate("new folder", { text: "NEEDLE", in: "src/pages" }),
  );
  writeProjectFiles(root, { "src/pages/a.ts": "NEEDLE;\n" });
  expect(gateAtBase(root)).toMatchObject({
    code: 1,
    found: [["new folder", "src/pages/a.ts:1"]],
  });
});

it("finds nothing in a folder that the change deletes, and checks the other gates", () => {
  const root = project(
    textGate("pages", { text: "getItem", in: "src/data" }),
    storage,
  );
  gitRun(root, "rm", "-rq", "src/data");
  writeProjectFiles(root, { "src/new.ts": "localStorage.key(0);\n" });
  const { code, found, warnings } = gateAtBase(root);
  expect([code, found]).toEqual([1, [["pages"], ["storage", "src/new.ts:1"]]]);
  expect(warnings).toContain('No text file in "src/data".');

  const asked = [
    ["--text", "getItem", "--in", "src/data", "SELECT * FROM hits"],
    ["--recipe", "find-text", "--params", "text=getItem,in=src/data"],
  ];
  for (const args of asked) {
    const { code, answer } = codemap(root, "query", "--json", ...args);
    expect([code, answer.error]).toEqual([1, 'No files in "src/data".']);
  }
});

it("searches the base of a project in a folder of the repository", () => {
  const repository = makeDir("codemap-gate-text-");
  initGitRepository(repository);
  const text = "localStorage;\n";
  commitProjectFiles(repository, "base", {
    "other/a.ts": text,
    [`app/${CONFIG}`]: JSON.stringify({ gates: [storage] }),
    "app/src/a.ts": text,
  });
  gitRun(repository, "switch", "-q", "-c", "change");
  writeProjectFiles(repository, { "other/b.ts": text, "app/src/b.ts": text });
  expect(gateAtBase(join(repository, "app"))).toMatchObject({
    code: 1,
    found: [["storage", "src/b.ts:1"]],
  });
});

it("searches for each gate's own text, and for the text of a new gate", () => {
  const read = textGate("read", { text: "getItem", code_only: true });
  const root = project(storage, read);
  const write = textGate("write", { text: "setItem", code_only: true });
  writeProjectFiles(root, {
    [CONFIG]: JSON.stringify({ gates: [storage, read, write] }),
    "src/b.ts": "a.getItem;\nb.setItem;\nc.setItem;\n",
  });
  expect(gateAtBase(root)).toMatchObject({
    found: [["storage"], ["read", "src/b.ts:1"]],
    changes: {
      gates: [{ name: "write", after_merge: { count: 2, max: 0 } }],
    },
  });
});

it("puts a counted text next to its number at the base", () => {
  const root = project();
  writeProjectRecipe(
    root,
    "lines-per-file",
    "WITH p(text) AS (SELECT ?) SELECT file_path, count(*) AS lines FROM hits, p GROUP BY file_path ORDER BY file_path",
    `---
measure:
  column: lines
  things: files
  path: file_path
params:
  - name: text
    type: string
    required: true
    changes_value: true
---
Lines per file.
`,
  );
  writeProjectFiles(root, {
    "src/a.ts": "localStorage;\nlocalStorage;\nlocalStorage;\n",
  });
  const { answer } = codemap(
    root,
    "query",
    "--json",
    "--recipe",
    "lines-per-file",
    "--params=text=localStorage",
    "--base=main",
  );
  expect(answer.error).toBeUndefined();
  expect(
    answer
      .filter((row: Row) => row.file_path === "src/a.ts")
      .map((row: { lines: number; base_value: number }) => [
        row.lines,
        row.base_value,
      ]),
  ).toEqual([[3, 2]]);
});
