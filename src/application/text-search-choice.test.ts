import { expect, test } from "bun:test";

import type { FoundFile, SearchHit } from "./text-search";
import { chooseHits, countSections } from "./text-search-choice";
import type { SearchSection } from "./text-search-files";

const ALL = ["code", "tests", "other"] as const;

function hit(
  file: FoundFile,
  line: number,
  { symbol = `f${line}`, text = "HIT" } = {},
): SearchHit {
  return {
    file_path: file.path,
    line_start: line,
    column_start: 0,
    column_end: 3,
    text,
    section: file.section,
    symbol: {
      name: symbol,
      inside: null,
      kind: "function",
      line_start: 1,
      line_end: 999,
    },
  };
}

function files(counts: Partial<Record<SearchSection, number[]>>): FoundFile[] {
  return ALL.flatMap((section) =>
    (counts[section] ?? []).map((lines, index) => ({
      path: `${section}/${index}.ts`,
      lines,
      section,
    })),
  );
}

function choose(
  found: FoundFile[],
  {
    limit,
    asked = ALL,
    ...like
  }: {
    limit?: number;
    asked?: readonly SearchSection[];
    symbol?: string;
    text?: string;
  } = {},
) {
  const read: string[] = [];
  const hits = chooseHits(found, asked, limit, (file) => {
    read.push(file.path);
    return Array.from({ length: file.lines }, (_, i) => hit(file, i + 1, like));
  });
  const shown = ALL.map(
    (section) => hits.filter((one) => one.section === section).length,
  );
  return { hits, shown, read };
}

test("up to 50 hits are all shown", () => {
  expect(choose(files({ code: [30], tests: [15], other: [5] })).shown).toEqual([
    30, 15, 5,
  ]);
});

test("of more hits it is 50 in code, 10 in tests and 10 in other files", () => {
  const found = files({ code: [40, 40], tests: [40], other: [40, 1] });
  const { shown, read } = choose(found);
  expect(shown).toEqual([50, 10, 10]);
  expect(read).toEqual(["code/0.ts", "code/1.ts", "tests/0.ts", "other/0.ts"]);
});

test("one section alone has room for 50", () => {
  const found = files({ code: [1], tests: [80] });
  expect(choose(found, { asked: ["tests"] }).shown).toEqual([0, 50, 0]);
});

test("of many hits a function shows 3 and names the lines of the others", () => {
  const { hits } = choose(files({ code: [51] }), { symbol: "same" });
  expect(hits.map((one) => one.line_start)).toEqual([1, 2, 3]);
  expect(hits[2]?.more_in_symbol).toEqual({
    lines: 48,
    first_lines: [4, 5, 6, 7, 8],
  });
  expect(hits[0]).not.toHaveProperty("more_in_symbol");
});

test("long lines take the room of further hits, but not of later sections", () => {
  const found = files({ code: [50], tests: [50], other: [50] });
  const { hits, shown } = choose(found, { text: "a".repeat(140) });
  expect(shown).toEqual([33, 6, 6]);
  const printed = hits.reduce((sum, { text }) => sum + text.length + 14, 0);
  expect(printed).toBeLessThan(8_600);
});

test("a limit is the number of hits, and -1 is no limit", () => {
  const found = files({ code: [40], tests: [40] });
  const long = { text: "a".repeat(140) };
  expect(choose(found, { limit: 45, ...long }).shown).toEqual([40, 5, 0]);
  expect(choose(found, { limit: -1, ...long }).shown).toEqual([40, 40, 0]);
  expect(choose(found, { limit: 0 }).read).toEqual([]);
});

test("what isn't shown is counted per folder", () => {
  const code = (path: string, lines: number): FoundFile => ({
    path,
    lines,
    section: "code",
  });
  const found = [
    code("a/b/c/one.ts", 5),
    code("a/b/two.ts", 3),
    code("top.ts", 4),
    code("whole.ts", 1),
  ];
  const hits = [hit(found[0]!, 1), hit(found[3]!, 1)];
  expect(countSections(found, hits)).toEqual([
    {
      section: "code",
      lines: 13,
      files: 4,
      not_shown: {
        lines: 11,
        files: 3,
        folders: [
          { folder: ".", lines: 4, files: 1 },
          { folder: "a/b/c", lines: 4, files: 1 },
          { folder: "a/b", lines: 3, files: 1 },
        ],
      },
    },
  ]);
});

test("many folders are put together, and at most 8 are named", () => {
  const deep = (top: string) =>
    Array.from({ length: 9 }, (_, i): FoundFile => ({
      path: `${top}/x/${i}/a.ts`,
      lines: 1,
      section: "code",
    }));
  const foldersOf = (found: FoundFile[]) =>
    countSections(found, [])[0]?.not_shown.folders.map((one) => one.folder);
  expect(foldersOf(["a", "b"].flatMap(deep))).toEqual(["a/x", "b/x"]);
  expect(foldersOf([..."abcdefghij"].flatMap(deep))).toHaveLength(8);
});

test("the first hit of a section has to fit too", () => {
  const long = { text: "a".repeat(200) };
  const { hits } = choose(files({ code: Array(40).fill(1) }), long);
  const lengths = hits.map(
    ({ file_path, text }) => file_path.length + text.length,
  );
  expect(hits.length).toBeLessThan(40);
  expect(lengths.reduce((sum, length) => sum + length, 0)).toBeLessThan(8_600);
});

test("lines around a hit don't take the room of its section away", () => {
  const found = files({ code: [1], tests: [1] });
  const before = Array(200).fill("a".repeat(100));
  const hits = chooseHits(found, ALL, undefined, (file) => [
    { ...hit(file, 1), before },
  ]);
  expect(hits).toHaveLength(2);
});

test("very long folder names are not all named", () => {
  const found = Array.from({ length: 5 }, (_, i): FoundFile => ({
    path: `${String(i).repeat(100)}/a.ts`,
    lines: 1,
    section: "code",
  }));
  const [code] = countSections(found, []);
  expect(code?.not_shown).toMatchObject({ lines: 5 });
  expect(code?.not_shown.folders).toHaveLength(3);
});

test("the line about further hits of a function takes room too", () => {
  const found = files({ code: Array(30).fill(4) });
  const { hits } = choose(found, { symbol: "same", text: "a".repeat(130) });
  expect(hits).toHaveLength(48);
});
