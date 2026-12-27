import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { resolveCodemapConfig } from "../config";
import {
  commitProjectFiles,
  initGitRepository,
  writeProjectFiles,
} from "../test-helpers/git-repo";
import { tempDirs } from "../test-helpers/temp-dirs";
import { searchFiles } from "./text-search";
import type { SearchRequest } from "./text-search";

const tempDir = tempDirs();

function project(files: Record<string, string>, { git = true } = {}): string {
  const root = tempDir("codemap-search-");
  writeProjectFiles(root, files);
  if (git) initGitRepository(root);
  return root;
}

function search(root: string, request: Partial<SearchRequest> = {}) {
  return searchFiles(resolveCodemapConfig(root, undefined), {
    texts: ["HIT"],
    ...request,
  });
}

const placesOf = ({ hits }: ReturnType<typeof search>) =>
  hits.map((hit) => `${hit.file_path}:${hit.line_start}:${hit.column_start}`);

describe("the files", () => {
  test("are all that Git doesn't ignore, by section and path", () => {
    const root = project({
      ".gitignore": "secret.txt\n",
      "secret.txt": "HIT",
      ".env": "KEY=HIT",
      "index.html": "<p>HIT</p>",
      "src/b.ts": "// HIT",
      "src/a.vue": "HIT",
      "src/b.test.ts": "// HIT",
      "build/out.ts": "// HIT",
    });
    expect(placesOf(search(root))).toEqual([
      "build/out.ts:1:3",
      "src/a.vue:1:0",
      "src/b.ts:1:3",
      "src/b.test.ts:1:3",
      ".env:1:4",
      "index.html:1:3",
    ]);
  });

  test("without Git don't include installed packages", () => {
    const root = project(
      {
        "a.ts": "// HIT",
        "node_modules/x/index.js": "// HIT",
        ".codemap/config.json": "HIT",
      },
      { git: false },
    );
    expect(placesOf(search(root))).toEqual(["a.ts:1:3"]);
  });

  test("that can't be searched are counted or named", () => {
    const root = project({ "a.ts": "// HIT", "picture.bin": "HIT\0" });
    writeFileSync(
      join(root, "big.sql"),
      Buffer.alloc(20 * 1024 * 1024 + 1, 97),
    );
    mkdirSync(join(root, "other"));
    initGitRepository(join(root, "other"));
    commitProjectFiles(join(root, "other"), "first", { "b.ts": "// HIT" });
    const { left_out, searched_files } = search(root);
    expect(searched_files).toBe(1);
    expect(left_out).toEqual({
      binary: 1,
      repositories: ["other/"],
      generated: [],
      too_big: ["big.sql"],
      unreadable: [],
      too_slow: [],
    });
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "that can't be read are named",
    () => {
      const root = project({ "a.ts": "// HIT", "locked.txt": "HIT" });
      chmodSync(join(root, "locked.txt"), 0);
      expect(search(root).left_out.unreadable).toEqual(["locked.txt"]);
    },
  );

  test.skipIf(process.platform === "win32")(
    "behind a link are found once, where they are",
    () => {
      const root = project({ "a.ts": "// HIT" });
      symlinkSync("a.ts", join(root, "link.ts"));
      const outside = project({ "c.ts": "// HIT" });
      symlinkSync(join(outside, "c.ts"), join(root, "outside.ts"));
      expect(placesOf(search(root))).toEqual(["a.ts:1:3"]);
    },
  );

  test.skipIf(process.platform === "win32")(
    "behind a link to a named pipe aren't waited for",
    () => {
      const root = project({ "a.ts": "// HIT" });
      expect(spawnSync("mkfifo", [join(root, "pipe")]).status).toBe(0);
      symlinkSync("pipe", join(root, "link.txt"));
      expect(placesOf(search(root))).toEqual(["a.ts:1:3"]);
    },
  );

  test("with generated code are named, their lines aren't hits", () => {
    const root = project({
      "a.ts": "// HIT",
      "lib/x.min.js": "HIT",
      "lib/y.min.js": "other",
    });
    const result = search(root);
    expect(placesOf(result)).toEqual(["a.ts:1:3"]);
    expect(result.left_out.generated).toEqual(["lib/x.min.js"]);
  });
});

describe("--in", () => {
  const files = {
    "app/[id]/page.tsx": "// HIT",
    "app/i/page.tsx": "// HIT",
    "app.ts": "// HIT",
    "docs/a.css": "/* HIT */",
    "readme.md": "HIT",
  };

  test.each([
    ["app", ["app/[id]/page.tsx:1:3", "app/i/page.tsx:1:3"]],
    ["app/", ["app/[id]/page.tsx:1:3", "app/i/page.tsx:1:3"]],
    ["./app/[id]", ["app/[id]/page.tsx:1:3"]],
    ["app.ts", ["app.ts:1:3"]],
    ["*.css", ["docs/a.css:1:3"]],
    ["app/**/*.tsx", ["app/[id]/page.tsx:1:3", "app/i/page.tsx:1:3"]],
    ["*.{css,md}", ["docs/a.css:1:3", "readme.md:1:0"]],
  ])("%s", (inPath, places) => {
    expect(placesOf(search(project(files), { inPath }))).toEqual(places);
  });

  test("without a file is an error, not an empty answer", () => {
    const root = project(files);
    expect(() => search(root, { inPath: "ap" })).toThrow('No files in "ap".');
    expect(() => search(root, { inPath: "*.scss" })).toThrow(
      'No files in "*.scss".',
    );
  });
});

describe("the text", () => {
  test("has the same places with CRLF, a byte order mark and other scripts", () => {
    const root = project({
      "crlf.txt": "one\r\nHIT\r\n",
      "mark.txt": "\uFEFFHIT",
      "script.txt": "größe 😀 HIT\n",
      "last.txt": "a\nHIT",
    });
    const result = search(root);
    expect(placesOf(result)).toEqual([
      "crlf.txt:2:0",
      "last.txt:2:0",
      "mark.txt:1:0",
      "script.txt:1:9",
    ]);
    expect(result.hits[0]?.text).toBe("HIT");
    expect(placesOf(search(root, { texts: ["HIT$"], regex: true }))).toEqual(
      placesOf(result),
    );
  });

  test("of a long line is cut around the hit, never inside a character", () => {
    const line = `${"😀".repeat(100)}aHIT${"b".repeat(5_000)}`;
    const [hit] = search(project({ "a.txt": line })).hits;
    expect(hit).toMatchObject({
      column_start: 201,
      column_end: 204,
      text: `${"😀".repeat(19)}aHIT${"b".repeat(98)}`,
      cut: { column_start: 162, line_length: 5_204 },
    });
    const start = project({ "a.txt": `HIT${"😀".repeat(200)}` });
    expect(search(start).hits[0]?.text).toBe(`HIT${"😀".repeat(68)}`);
  });

  test("has no line after its last line break", () => {
    const root = project({ "a.txt": "one\ntwo\n" });
    expect(placesOf(search(root, { texts: ["$"], regex: true }))).toEqual([
      "a.txt:1:3",
      "a.txt:2:3",
    ]);
  });

  test("has the lines around it when asked for", () => {
    const root = project({ "a.txt": "1\n2\nHIT\n4\n5\n" });
    const [hit] = search(root, { context: 1 }).hits;
    expect([hit?.before, hit?.after]).toEqual([["2"], ["4"]]);
  });
});

describe("without a hit", () => {
  test("the lines in any case are counted", () => {
    const root = project({ "a.ts": "// hit\n// Hit", "b.ts": "" });
    expect(search(root)).toMatchObject({
      lines: 0,
      hits: [],
      searched_files: 2,
      any_case: { lines: 2, files: 1 },
    });
  });

  test("in any case nothing is suggested, beside a hit neither", () => {
    const both = project({ "a.ts": "// HIT\n// hit" });
    expect(search(both)).not.toHaveProperty("any_case");
    const root = project({ "a.ts": "// other" });
    expect(search(root)).not.toHaveProperty("any_case");
    expect(search(root, { ignoreCase: true })).not.toHaveProperty("any_case");
  });

  test("in one section the others are still counted", () => {
    const root = project({ "a.ts": "// HIT", "b.md": "HIT\nHIT" });
    const { lines, sections } = search(root, { only: "tests" });
    expect(lines).toBe(0);
    expect(sections.map(({ section, lines }) => ({ section, lines }))).toEqual([
      { section: "code", lines: 1 },
      { section: "other", lines: 2 },
    ]);
  });
});

test("a file with a syntax error is named", () => {
  const root = project({ "a.ts": "function ( { HIT" });
  const { hits, unparsed } = search(root);
  expect(hits[0]?.symbol).toBeNull();
  expect(unparsed).toEqual(["a.ts"]);
});

test("the pattern is announced for each file, in the choice too", () => {
  const root = project({ "a.ts": "// HIT", "b.ts": "" });
  const seen: (string | undefined)[] = [];
  searchFiles(
    resolveCodemapConfig(root, undefined),
    { texts: ["HIT"] },
    { onMatching: (path) => seen.push(path) },
  );
  expect(seen).toStrictEqual([
    "a.ts",
    undefined,
    "b.ts",
    undefined,
    "a.ts",
    undefined,
  ]);
});

test("a damaged index is like none", () => {
  const files = { "a.ts": "function save() {\n  HIT;\n}" };
  const root = project({
    ...files,
    ".codemap/index.db": "damaged ".repeat(500),
  });
  const { hits } = search(root, { only: "code" });
  expect(hits.map(({ symbol }) => symbol?.full_name)).toEqual(["save"]);
});
