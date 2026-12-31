import { describe, expect, it } from "bun:test";
import {
  copyFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import {
  commitProjectFiles,
  gitRun,
  initGitRepository,
  writeProjectFiles,
} from "../test-helpers/git-repo";
import { runCli } from "../test-helpers/introduced-gate";
import type { Files, Row } from "../test-helpers/introduced-gate";
import { tempDirs } from "../test-helpers/temp-dirs";

const makeDir = tempDirs();

const TODOS = {
  sql: "SELECT file_path, line_number, kind, content FROM markers",
};
const code = (name: string, ...todos: string[]): string =>
  [
    ...Array.from({ length: 8 }, (_, i) => `export const ${name}${i} = ${i};`),
    ...todos.map((todo) => `// TODO ${todo}`),
    "",
  ].join("\n");

function project(files: Files, { gate = TODOS as object, folder = "" } = {}) {
  const repository = makeDir("codemap-gate-renames-");
  const root = join(repository, folder);
  const gates = [
    { name: "g", level: "error", scope: "introduced", max: 0, ...gate },
  ];
  initGitRepository(repository);
  mkdirSync(root, { recursive: true });
  commitProjectFiles(root, "base", {
    ".gitignore": ".codemap/index.*\n.codemap/audit-cache/\n",
    ".codemap/config.json": JSON.stringify({ gates }),
    ...files,
  });
  gitRun(repository, "tag", "base");
  return root;
}

function move(root: string, from: string, to: string): void {
  mkdirSync(dirname(join(root, to)), { recursive: true });
  renameSync(join(root, from), join(root, to));
}

function found(root: string): string[] {
  const { error, gates } = JSON.parse(
    runCli(root, "gate", "--json", "--base", "base"),
  );
  expect(error).toBeUndefined();
  const [{ count, rows }] = gates as [{ count: number; rows: Row[] }];
  expect(count).toBe(rows.length);
  return rows.map(
    ({ file_path, content, matched_value }) =>
      `${file_path}: ${content ?? matched_value}`,
  );
}

const changes = (root: string) =>
  JSON.parse(runCli(root, "changes", "--json", "--base", "base"));

const commit = (root: string) => commitProjectFiles(root, "change");
const states: [string, (root: string) => void][] = [
  ["untracked", () => {}],
  ["staged", (root) => gitRun(root, "add", "-A")],
  ["committed", commit],
];

describe.each(states)("a renamed file, %s,", (_, finish) => {
  it("keeps its old findings", () => {
    const root = project({ "src/bad.ts": "// TODO old\n" });
    move(root, "src/bad.ts", "src/bad2.ts");
    finish(root);
    expect(found(root)).toEqual([]);
  });

  it("shows a new finding", () => {
    const root = project({ "src/bad.ts": code("a", "old") });
    move(root, "src/bad.ts", "src/bad2.ts");
    writeProjectFiles(root, { "src/bad2.ts": code("a", "new", "old") });
    finish(root);
    expect(found(root)).toEqual(["src/bad2.ts: new"]);
  });

  it("shows the second of two equal findings", () => {
    const root = project({ "src/bad.ts": code("a", "same") });
    move(root, "src/bad.ts", "src/bad2.ts");
    writeProjectFiles(root, { "src/bad2.ts": code("a", "same", "same") });
    finish(root);
    expect(found(root)).toEqual(["src/bad2.ts: same"]);
  });

  it("is followed in a project below the root of the repository", () => {
    const root = project(
      { "src/bad.ts": code("a", "old") },
      { folder: "packages/app" },
    );
    move(root, "src/bad.ts", "lib/bad.ts");
    finish(root);
    expect(found(root)).toEqual([]);
  });
});

it("keeps the old findings of a folder with many files", () => {
  const files = Object.fromEntries(
    Array.from({ length: 60 }, (_, i) => [
      `src/old/deep/f${i}.ts`,
      code(`f${i}_`, `todo ${i}`),
    ]),
  );
  const root = project(files);
  move(root, "src/old", "lib/new");
  writeProjectFiles(root, {
    "lib/new/deep/f7.ts": code("f7_", "todo 7", "one more"),
  });
  expect(found(root)).toEqual(["lib/new/deep/f7.ts: one more"]);
  commit(root);
  expect(found(root)).toEqual(["lib/new/deep/f7.ts: one more"]);
});

it("counts what Git doesn't call a rename as new", () => {
  const root = project({ "src/bad.ts": code("a", "old") });
  gitRun(root, "rm", "-q", "src/bad.ts");
  writeProjectFiles(root, {
    "src/other.ts": `// TODO old\n${"x();\n".repeat(20)}`,
  });
  expect(found(root)).toEqual(["src/other.ts: old"]);
});

it("replaces the old path only in columns that hold a path", () => {
  const root = project({ "src/a.ts": code("a", "src/a.ts") });
  move(root, "src/a.ts", "src/b.ts");
  expect(found(root)).toEqual([]);
  writeProjectFiles(root, { "src/b.ts": code("a", "src/b.ts") });
  expect(found(root)).toEqual(["src/b.ts: src/b.ts"]);
});

it("follows a file out of a folder that only has the name of Codemap's", () => {
  const root = project({ "src/.codemap/bad.ts": code("a", "old") });
  move(root, "src/.codemap/bad.ts", "src/.codemap/bad2.ts");
  expect(found(root)).toEqual([]);
  writeProjectFiles(root, {
    "src/.codemap/bad2.ts": code("a", "old", "new"),
  });
  expect(found(root)).toEqual(["src/.codemap/bad2.ts: new"]);
});

it("counts the findings of a copy as new", () => {
  const root = project({ "src/a.ts": code("a", "old") });
  copyFileSync(join(root, "src/a.ts"), join(root, "src/copy.ts"));
  expect(found(root)).toEqual(["src/copy.ts: old"]);
  move(root, "src/a.ts", "src/b.ts");
  expect(found(root)).toHaveLength(1);
});

it("follows a file whose name changes only its case", () => {
  const root = project({ "src/bad.ts": code("a", "old") });
  gitRun(root, "mv", "src/bad.ts", "src/tmp.ts");
  gitRun(root, "mv", "src/tmp.ts", "src/Bad.ts");
  expect(found(root)).toEqual([]);
  commit(root);
  expect(found(root)).toEqual([]);
});

it.each([
  ["case", "src/bad.ts", "src/Bad.ts"],
  ["the case of a folder", "src/Old/bad.ts", "src/old/bad.ts"],
  ["Unicode form", "src/caf\u00e9.ts", "src/cafe\u0301.ts"],
])("follows a rename without Git that changes only %s", (_, from, to) => {
  const root = project({ [from]: code("a", "old") });
  const isFolder = dirname(from) !== dirname(to);
  const [old, now] = isFolder ? [dirname(from), dirname(to)] : [from, to];
  move(root, old, "tmp");
  move(root, "tmp", now);
  expect(found(root)).toEqual([]);
  const { files, declarations } = changes(root);
  expect([files.changed, declarations.moved]).toEqual([1, 0]);

  writeProjectFiles(root, { [to]: code("a", "old", "new") });
  expect(found(root)).toEqual([`${to}: new`]);
  commit(root);
  expect(found(root)).toEqual([`${to}: new`]);
});

describe("a new path that existed in the base, where Git sees no rename", () => {
  // External: Git never splits a changed file of less than 400 bytes.
  const [longA, longB] = ["a", "b"].map((name) => name.repeat(50)) as [
    string,
    string,
  ];

  it("counts the findings that are new under it when two files swap their names", () => {
    const root = project({
      "src/a.ts": code(longA, "of a", "of both"),
      "src/b.ts": code(longB, "of b", "of both"),
    });
    move(root, "src/a.ts", "src/tmp.ts");
    move(root, "src/b.ts", "src/a.ts");
    move(root, "src/tmp.ts", "src/b.ts");
    commit(root);
    expect(found(root)).toEqual(["src/a.ts: of b", "src/b.ts: of a"]);
  });

  it("counts one more equal finding when a file replaces another", () => {
    const root = project({
      "src/a.ts": code(longA, "same"),
      "src/b.ts": code(longB, "same"),
    });
    gitRun(root, "rm", "-q", "src/b.ts");
    move(root, "src/a.ts", "src/b.ts");
    writeProjectFiles(root, { "src/b.ts": code(longA, "same", "same") });
    commit(root);
    expect(found(root)).toEqual(["src/b.ts: same"]);
  });
});

describe("a gate on boundaries", () => {
  const boundary = (name: string, from: string) => ({
    name,
    from_glob: `src/${from}/**`,
    to_glob: "src/db/**",
    action: "deny",
  });
  const boundaries = [boundary("ui", "ui"), boundary("shared", "shared")];
  const importing = (path: string, name: string) =>
    `import { db0 } from "${path}";\n${code(name)}export const used = db0;\n`;
  const inFolder = (folder: string) => {
    const root = project(
      {
        [`src/${folder}/page.ts`]: importing("../db/query", "page"),
        "src/db/query.ts": code("db"),
      },
      { gate: { recipe: "rule-violations" } },
    );
    const file = join(root, ".codemap/config.json");
    const config = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...config, boundaries }));
    commit(root);
    gitRun(root, "tag", "-f", "base");
    return root;
  };

  it("counts a file that moves into a forbidden folder", () => {
    const root = inFolder("app");
    move(root, "src/app/page.ts", "src/ui/page.ts");
    expect(found(root)).toEqual(["src/ui/page.ts: src/db/query.ts"]);
  });

  it("counts a file that moves under another rule", () => {
    const root = inFolder("ui");
    move(root, "src/ui/page.ts", "src/shared/page.ts");
    expect(found(root)).toEqual(["src/shared/page.ts: src/db/query.ts"]);
  });

  it("follows both files of a row", () => {
    const root = inFolder("ui");
    move(root, "src/ui/page.ts", "src/ui/main/page.ts");
    move(root, "src/db/query.ts", "src/db/read.ts");
    writeProjectFiles(root, {
      "src/ui/main/page.ts": importing("../../db/read", "page"),
    });
    expect(found(root)).toEqual([]);
    move(root, "src/ui/main/page.ts", "src/ui/page.ts");
    writeProjectFiles(root, {
      "src/ui/page.ts": importing("../db/read", "page"),
    });
    expect(found(root)).toEqual([]);
  });
});

it("gives the same findings in every format", () => {
  const formats = ["sarif", "annotations", "markdown"];
  const root = project({ "src/bad.ts": code("a", "old") });
  const print = (format: string) =>
    runCli(root, "gate", "--base", "base", "--format", format);
  const unchanged = formats.map(print);
  move(root, "src/bad.ts", "src/bad2.ts");
  expect(formats.map(print)).toEqual(unchanged);
  writeProjectFiles(root, { "src/bad2.ts": code("a", "new", "old") });
  for (const answer of formats.map(print)) {
    expect(answer.match(/src\/bad2\.ts/g)?.length).toBeGreaterThan(0);
    expect(answer).not.toMatch(/bad2\.ts\D+10\b/);
  }
});

it.each(states)("`query --base` finds the old value, %s", (_, finish) => {
  const root = project({ "src/bad.ts": code("a") });
  move(root, "src/bad.ts", "src/bad2.ts");
  writeProjectFiles(root, { "src/bad2.ts": code("a", "more") });
  finish(root);
  const rows = JSON.parse(
    runCli(
      root,
      "query",
      "--json",
      "--recipe",
      "files-largest",
      "--base",
      "base",
    ),
  ) as Row[];
  expect(
    rows.map(({ file_path, line_count, base_value }) => [
      file_path,
      line_count,
      base_value,
    ]),
  ).toEqual([["src/bad2.ts", 10, 9]]);
});

it.each(states)("`changes` sees the same file, %s", (_, finish) => {
  const root = project({ "src/bad.ts": code("a") });
  move(root, "src/bad.ts", "src/bad2.ts");
  finish(root);
  const { files, declarations } = changes(root);
  expect(files).toMatchObject({
    changed: 1,
    without_changed_declarations: ["src/bad2.ts"],
  });
  expect(declarations).toMatchObject({ added: 0, removed: 0, moved: 0 });
});

describe("untracked files next to a rename", () => {
  const renamed = () => {
    const root = project({ "src/bad.ts": code("a", "old") });
    move(root, "src/bad.ts", "src/bad2.ts");
    return root;
  };
  const changed = (root: string): number => changes(root).files.changed;

  it("can be a repository of its own", () => {
    const root = renamed();
    const inner = join(root, "inner");
    mkdirSync(inner);
    initGitRepository(inner);
    commitProjectFiles(inner, "inner", { "a.ts": "// TODO inner\n" });
    expect(found(root)).not.toContain("src/bad2.ts: old");
    expect(changed(root)).toBe(2);
  });

  it("leave no trace in the repository", () => {
    const root = renamed();
    const listGit = () => [
      gitRun(root, "status", "--porcelain", "-uall"),
      readdirSync(join(root, ".git")),
      gitRun(root, "count-objects"),
    ];
    runCli(root, "query", "SELECT 1");
    const before = listGit();
    expect(found(root)).toEqual([]);
    expect(listGit()).toEqual(before);
  });

  it("don't hide an edit that keeps the size and time of a file", () => {
    const root = project({ "src/bad.ts": code("a", "old") });
    const time = 1_700_000_000;
    const setTime = (path: string) => utimesSync(join(root, path), time, time);
    gitRun(root, "config", "core.trustctime", "false");
    gitRun(root, "config", "core.checkStat", "minimal");
    setTime("src/bad.ts");
    gitRun(root, "update-index", "--refresh");
    writeProjectFiles(root, {
      "src/bad.ts": code("a", "new"),
      "src/more.ts": code("more"),
    });
    setTime("src/bad.ts");
    setTime(".git/index");
    expect(changed(root)).toBe(2);
  });
});

it("follows both files of an import in `call-path`", () => {
  const root = project(
    {
      "src/a.ts": `import "./b";\n${code("a")}export function start() {}\n`,
      "src/b.ts": `${code("b")}export function end() {}\n`,
    },
    {
      gate: {
        recipe: "call-path",
        params: { from: "start", to: "end", via: "dependencies" },
      },
    },
  );
  expect(found(root)).toEqual([]);
  move(root, "src/a.ts", "lib/a.ts");
  move(root, "src/b.ts", "lib/b.ts");
  expect(found(root)).toEqual([]);
});
