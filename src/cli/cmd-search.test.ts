import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";

import type { EnclosingSymbol } from "../application/enclosing-symbols";
import type { SearchHit } from "../application/text-search";
import {
  deterministicGitEnv,
  initGitRepository,
  writeProjectFiles,
} from "../test-helpers/git-repo";
import { tempDirs } from "../test-helpers/temp-dirs";
import { parseSearchRest } from "./cmd-search";

const tempDir = tempDirs();
const CLI = join(import.meta.dir, "../index.ts");
const SLOW_ON_LONG_WORDS = "(\\w+HIT)";
const LONG_WORD = "a".repeat(3_000_000);

function project(files: Record<string, string>): string {
  const root = tempDir("codemap-cmd-search-");
  writeProjectFiles(root, files);
  initGitRepository(root);
  return root;
}

function codemap(root: string, ...args: string[]) {
  const { stdout, stderr, status } = spawnSync(
    process.execPath,
    [CLI, ...args],
    { cwd: root, encoding: "utf8", env: deterministicGitEnv() },
  );
  return { stdout, stderr, status };
}

function placesOf(root: string, ...args: string[]) {
  const { stdout, stderr, status } = codemap(root, "search", "--json", ...args);
  if (status !== 0) throw new Error(stderr + stdout);
  const { hits } = JSON.parse(stdout);
  return hits.map(
    (hit: {
      file_path: string;
      line_start: number;
      symbol: { name: string } | null;
    }) => [hit.file_path, hit.line_start, hit.symbol?.name],
  );
}

describe("options", () => {
  const parse = (...args: string[]) => parseSearchRest(["search", ...args]);

  test("stand anywhere among the texts", () => {
    expect(
      parse("a", "-i", "-w", "--in", "src", "b", "--only=code", "-C", "2"),
    ).toEqual({
      kind: "run",
      texts: ["a", "b"],
      json: false,
      ignoreCase: true,
      wholeWord: true,
      inPath: "src",
      only: "code",
      context: 2,
    });
    expect(parse("--regex", "a", "--limit", "-1", "--json")).toEqual({
      kind: "run",
      texts: ["a"],
      json: true,
      regex: true,
      limit: -1,
    });
  });

  test("end at --", () => {
    expect(parse("-i", "--", "--json", "-x")).toMatchObject({
      texts: ["--json", "-x"],
      json: false,
    });
  });

  test.each([
    [[], "what to search for? For example 'Cannot read'."],
    [
      ["--foo"],
      "unknown option \"--foo\". To search for it: codemap search -- '--foo'. All options: codemap search --help.",
    ],
    [["a", "--in"], '"--in" needs a folder, file or pattern.'],
    [["a", "--only", "docs"], '"--only" needs code, tests or other.'],
    [["a", "-C", "-1"], '"-C" needs a number of lines.'],
    [
      ["a", "--limit", "many"],
      '"--limit" needs a whole number, or -1 for all.',
    ],
  ])("%j are refused", (args, message) => {
    expect(parse(...args)).toEqual({
      kind: "error",
      message: `codemap search: ${message}`,
    });
  });
});

test("needs no index and writes nothing", () => {
  const root = project({ "a.ts": "function save() {\n  HIT;\n}\n" });
  expect(codemap(root, "search", "HIT")).toEqual({
    stdout: `1 line in 1 file contains "HIT".
code
a.ts
  save  1-3
    2: HIT;

Callers: codemap impact <name> --in <file>
`,
    stderr: "",
    status: 0,
  });
  expect(existsSync(join(root, ".codemap"))).toBe(false);
});

test("is right after an edit, for a new and for a deleted file", () => {
  const root = project({
    "edited.ts": "function before() {\n  HIT;\n}\n",
    "same.ts": "function same() {\n  HIT;\n}\n",
    "gone.ts": "function gone() {\n  HIT;\n}\n",
  });
  expect(codemap(root).status).toBe(0);
  writeProjectFiles(root, {
    "edited.ts": "\n\nfunction after() {\n  HIT;\n}\n",
    "new.ts": "function added() {\n  HIT;\n}\n",
  });
  rmSync(join(root, "gone.ts"));
  expect(placesOf(root, "HIT")).toEqual([
    ["edited.ts", 4, "after"],
    ["new.ts", 2, "added"],
    ["same.ts", 2, "same"],
  ]);
  const index = codemap(root, "query", "--json", "SELECT path FROM files");
  expect(index.stdout).toContain("new.ts");
});

test("takes the functions from the index while the file is the same", () => {
  const root = project({ "a.ts": "function save() {\n  HIT;\n}\n" });
  expect(codemap(root).status).toBe(0);
  const renamed = spawnSync(
    process.execPath,
    [
      "-e",
      `new (require("bun:sqlite").Database)(".codemap/index.db").run("UPDATE symbols SET name = 'indexed'")`,
    ],
    { cwd: root },
  );
  expect(renamed.status).toBe(0);
  expect(placesOf(root, "HIT")).toEqual([["a.ts", 2, "indexed"]]);
});

test("knows from the index that a file has tests", () => {
  const root = project({ "a.checks.ts": 'test("HIT", () => {});\n' });
  const sectionOf = () => {
    const { stdout } = codemap(root, "search", "HIT", "--json");
    return JSON.parse(stdout).hits[0].section;
  };
  expect(sectionOf()).toBe("code");
  expect(codemap(root).status).toBe(0);
  expect(sectionOf()).toBe("tests");
});

test("a text that looks like an option goes after --", () => {
  const root = project({ "a.md": "use --root\n" });
  expect(placesOf(root, "--", "--root", "other")).toEqual([
    ["a.md", 1, undefined],
  ]);
});

test("an error is one line, with --json as JSON", () => {
  const root = project({ "a.ts": "" });
  const args = ["search", "a", "--in", "nowhere"];
  expect(codemap(root, ...args)).toEqual({
    stdout: "",
    stderr: 'codemap search: No files in "nowhere".\n',
    status: 1,
  });
  expect(JSON.parse(codemap(root, ...args, "--json").stdout)).toEqual({
    error: 'codemap search: No files in "nowhere".',
  });
});

test("a regular expression finds the same as in other tools", () => {
  const root = project({ "a.ts": "const debounce = 1;\ndebounce(2);\n" });
  expect(placesOf(root, "--regex", "\\bdebounce\\(")).toEqual([
    ["a.ts", 2, undefined],
  ]);
  expect(codemap(root, "search", "--regex", "(").stderr).toStartWith(
    "codemap search: Not a valid regular expression: (",
  );
});

test("a regular expression that takes too long for a file is stopped there and says so", () => {
  const root = project({
    "a.txt": "aHIT",
    "b.txt": LONG_WORD,
    "c.txt": "cHIT",
  });
  expect(codemap(root, "search", "--regex", SLOW_ON_LONG_WORDS)).toEqual({
    stdout: `2 lines in 2 files match /(\\w+HIT)/.
other files
a.txt
  1: aHIT
c.txt
  1: cHIT

Not searched: 1 file where the expression takes too long (b.txt).
`,
    stderr: "",
    status: 0,
  });
});

test("a regular expression that takes too long for three files is an error", () => {
  const files = ["1.txt", "2.txt", "3.txt"].map((name) => [name, LONG_WORD]);
  const root = project(Object.fromEntries(files));
  expect(codemap(root, "search", "--regex", SLOW_ON_LONG_WORDS)).toEqual({
    stdout: "",
    stderr:
      "codemap search: Stopped: the regular expression takes more than a second for one file, in 1.txt, 2.txt, 3.txt. A repetition inside a repetition, such as (a+)+, can take forever.\n",
    status: 1,
  });
});

test("impact knows every function that search names, or the one it stands behind", () => {
  const root = project({
    "a.ts": `const obj = { nested: { deep() {
  HIT; } } };
class Box {
  *[Symbol.iterator]() {
    HIT; }
  #secret() {
    HIT; }
  get size() {
    HIT; }
  open = () => {
    const inner = () => {
      HIT; };
  };
}
function save() {
  setTimeout(function later() {
    HIT; });
}
`,
  });
  const { hits } = JSON.parse(codemap(root, "search", "HIT", "--json").stdout);
  const symbols: EnclosingSymbol[] = hits.map((hit: SearchHit) => hit.symbol);
  expect(
    symbols.map(({ name, indexed_as }) => [name, indexed_as?.name]),
  ).toEqual([
    ["deep", undefined],
    ["Box", undefined],
    ["secret", undefined],
    ["size", undefined],
    ["inner", undefined],
    ["later", "save"],
  ]);
  for (const { name } of symbols.map((one) => one.indexed_as ?? one)) {
    const { stdout } = codemap(root, "impact", name, "--in", "a.ts", "--json");
    expect(JSON.parse(stdout).target).toMatchObject({
      name,
      matched_in: ["a.ts"],
    });
  }
});
