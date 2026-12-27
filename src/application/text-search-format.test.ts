import { expect, test } from "bun:test";

import type { SearchHit, SearchRequest, SearchResult } from "./text-search";
import { chooseHits, countSections, SECTIONS } from "./text-search-choice";
import { formatSearchResult } from "./text-search-format";

const request: SearchRequest = { texts: ["HIT"] };

const nothing: SearchResult = {
  lines: 0,
  files: 0,
  shown: 0,
  sections: [],
  hits: [],
  searched_files: 1_234,
  left_out: {
    binary: 0,
    repositories: [],
    links: [],
    pipes: [],
    generated: [],
    too_big: [],
    unreadable: [],
    not_utf8: [],
    too_slow: [],
  },
  unparsed: [],
  languages_without_functions: [],
};

const all = { lines: 0, files: 0, folders: [] };

const save = {
  name: "save",
  inside: "Store",
  kind: "method",
  line_start: 3,
  line_end: 9,
};

function hit(line: number, text: string, more: Partial<SearchHit> = {}) {
  const column_start = text.indexOf("HIT");
  return {
    file_path: "a.ts",
    line_start: line,
    column_start,
    column_end: column_start + 3,
    text,
    section: "code" as const,
    symbol: null,
    ...more,
  };
}

function found(hits: SearchHit[], more: Partial<SearchResult> = {}) {
  const count = { lines: hits.length, files: 1 };
  return {
    ...nothing,
    ...count,
    shown: hits.length,
    sections: [{ section: "code" as const, ...count, not_shown: all }],
    hits,
    ...more,
  };
}

const lines = (...text: string[]) => text.join("\n");

test("hits are grouped by file and function", () => {
  const result = found([
    hit(1, "import HIT;"),
    hit(4, "    HIT();", { symbol: save }),
    hit(5, "    x(HIT);  ", { symbol: save }),
  ]);
  expect(formatSearchResult(result, request)).toBe(
    lines(
      '3 lines in 1 file contain "HIT".',
      "code",
      "a.ts",
      "  1: import HIT;",
      "  save  3-9  in Store",
      "    4: HIT();",
      "    5: x(HIT);",
      "",
      "Callers: codemap impact <name> --in <file>",
    ),
  );
});

test("a line that names its function itself needs no heading", () => {
  const go = { ...save, name: "go", inside: null, kind: "function" };
  const one = { ...go, line_start: 12, line_end: 12 };
  const result = found([
    hit(3, "function go(HIT) {", { symbol: go }),
    hit(5, "  HIT", { symbol: go }),
    hit(12, "const one = HIT;", { symbol: one }),
    hit(20, "  save(HIT) {", { symbol: { ...save, line_start: 20 } }),
  ]);
  expect(formatSearchResult(result, request).split("\n").slice(3, 8)).toEqual([
    "  3-9: function go(HIT) {",
    "    5: HIT",
    "  12: const one = HIT;",
    "  save  20-9  in Store",
    "    20: save(HIT) {",
  ]);
});

test("a function that impact doesn't know stands behind the name to ask for", () => {
  const later = {
    name: "later",
    inside: "Store.save",
    kind: "function",
    line_start: 4,
    line_end: 6,
    indexed_as: save,
  };
  const list = { ...later, name: "list", inside: null, indexed_as: null };
  const result = found([
    hit(5, "HIT", { symbol: later }),
    hit(8, "each(function one() { HIT })", {
      symbol: { ...later, name: "one", line_start: 8, line_end: 8 },
    }),
    hit(20, "get(function list(HIT) {", {
      symbol: { ...list, line_start: 20, line_end: 22 },
    }),
    hit(30, "get(function one() { HIT })", {
      symbol: { ...list, name: "one", line_start: 30, line_end: 30 },
    }),
  ]);
  expect(formatSearchResult(result, request).split("\n").slice(3)).toEqual([
    "  save > later  4-6  in Store",
    "    5: HIT",
    "  save  3-9  in Store",
    "    8: each(function one() { HIT })",
    "  <module> > list  20-22",
    "    20: get(function list(HIT) {",
    "  30: get(function one() { HIT })",
    "",
    'Callers: codemap impact <name> --in <file>. Of "a > b" take a: b has no entry in the index.',
  ]);
});

test("a choice says how many lines there are, what is missing and how to get it", () => {
  const more_in_symbol = { lines: 7, first_lines: [6, 7, 8, 9, 10] };
  const result = found([hit(5, "HIT", { symbol: save, more_in_symbol })], {
    lines: 12_345,
    files: 67,
    sections: [
      {
        section: "code",
        lines: 12_000,
        files: 60,
        not_shown: {
          lines: 11_999,
          files: 60,
          folders: [{ folder: "src/a", lines: 11_000, files: 50 }],
        },
      },
      { section: "other", lines: 345, files: 7, not_shown: all },
    ],
  });
  expect(formatSearchResult(result, request)).toBe(
    lines(
      '12,345 lines in 67 files contain "HIT". Shown: 1. All: --limit -1. Narrower: --in <folder>.',
      "code: 12,000 lines in 60 files",
      "a.ts",
      "  save  3-9  in Store",
      "    5: HIT",
      "    +7 more here: 6, 7, 8, 9, 10, …",
      "  not shown: 11,999 lines in 60 files: src/a 11,000, other folders 999",
      "",
      "other files: 345 lines in 7 files",
      "",
      "Callers: codemap impact <name> --in <file>",
    ),
  );
});

test("lines around a hit are printed once", () => {
  const result = found([
    hit(2, "HIT", { before: ["one"], after: ["HIT", "four"] }),
    hit(3, "HIT", { before: ["one", "HIT"], after: ["four", "five"] }),
  ]);
  expect(formatSearchResult(result, request).split("\n").slice(3)).toEqual([
    "  1- one",
    "  2: HIT",
    "  3: HIT",
    "  4- four",
    "  5- five",
  ]);
});

test("a cut line shows where it is cut, and the match is marked", () => {
  const cut = { column_start: 100, line_length: 5_000 };
  const long = hit(1, "before HIT after", {
    cut,
    column_start: 107,
    column_end: 110,
  });
  const style = {
    path: (text: string) => `<${text}>`,
    match: (text: string) => `[${text}]`,
  };
  expect(
    formatSearchResult(found([long]), request, style)
      .split("\n")
      .slice(2),
  ).toEqual(["<a.ts>", "  1: …before [HIT] after…"]);
});

test("the first line repeats what was asked for", () => {
  const one = found([hit(1, "HIT")]);
  const first = (more: Partial<SearchRequest>) =>
    formatSearchResult(one, { ...request, ...more }).split("\n")[0];
  expect(first({ texts: ["a", "b"], only: "code", inPath: "src" })).toBe(
    '1 line in 1 file contains "a" or "b" in code in src.',
  );
  expect(first({ regex: true, ignoreCase: true, wholeWord: true })).toBe(
    "1 line in 1 file matches /HIT/ (any case, whole word).",
  );
});

test("other sections are counted when one is asked for", () => {
  const result = found([hit(1, "HIT")]);
  result.sections.push({
    section: "tests",
    lines: 1_500,
    files: 2,
    not_shown: { lines: 1_500, files: 2, folders: [] },
  });
  const text = formatSearchResult(result, { ...request, only: "code" });
  expect(text.split("\n").slice(1)).toEqual([
    "code",
    "a.ts",
    "  1: HIT",
    "",
    "Lines elsewhere: tests 1,500.",
  ]);
});

test("no hit is an answer: how much was searched, what wasn't, and what to try", () => {
  expect(formatSearchResult(nothing, request)).toBe(
    lines(
      'No line contains "HIT". Searched 1,234 text files, case-sensitive.',
      "A text built from parts isn't found as a whole: try a shorter part.",
    ),
  );
  const { left_out } = nothing;
  expect(
    formatSearchResult(
      {
        ...nothing,
        any_case: { lines: 2, files: 1 },
        left_out: { ...left_out, binary: 1, repositories: ["lib/x"] },
      },
      request,
    ),
  ).toBe(
    lines(
      'No line contains "HIT". Searched 1,234 text files, case-sensitive.',
      "In any case (-i): 2 lines in 1 file.",
      "",
      "Not searched: 1 binary file, 1 repository (lib/x).",
    ),
  );
});

test("what wasn't searched is said beside hits too, in one line", () => {
  const result = found([hit(1, "HIT")], {
    unparsed: ["a.ts"],
    languages_without_functions: [".py", ".vue"],
    left_out: {
      binary: 1_234,
      repositories: ["lib/x"],
      links: ["1", "2", "3", "4"],
      pipes: ["pipe"],
      generated: ["1.js", "2.js"],
      too_big: ["big.sql"],
      unreadable: ["locked"],
      not_utf8: ["old.txt"],
      too_slow: ["slow.txt"],
    },
  });
  expect(formatSearchResult(result, request).split("\n").slice(2)).toEqual([
    "a.ts  (syntax error: functions unknown)",
    "  1: HIT",
    "",
    "Functions are unknown in .py, .vue files.",
    "Also in generated files: 1.js, 2.js",
    "Not searched: 1,234 binary files, 1 repository (lib/x), 4 links out of the project (1, 2, 3 and 1 more), 1 pipe (pipe), 1 file over 20 MB (big.sql), 1 file that can't be read (locked), 1 file that isn't UTF-8 (old.txt), 1 file where the expression takes too long (slow.txt).",
  ]);
});

test("a test has its kind and its name, a long one is cut", () => {
  const it = (name: string, line_start: number) => ({
    ...save,
    name,
    kind: "it",
    inside: null,
    line_start,
  });
  const result = found([
    hit(4, "HIT", { symbol: it("saves", 3) }),
    hit(6, "HIT", { symbol: it("a".repeat(70), 5) }),
    hit(7, "it(HIT", { symbol: it("saves again", 7) }),
  ]);
  expect(formatSearchResult(result, request).split("\n").slice(3)).toEqual([
    '  it "saves"  3-9',
    "    4: HIT",
    `  it "${"a".repeat(50)}…"  5-9`,
    "    6: HIT",
    "  7-9: it(HIT",
  ]);
});

test.each([
  ["one hit in each file", [10_001]],
  ["several hits in each file", [10_001, 10_002, 10_003]],
])(
  "a full answer without a limit stays below 10,000 characters: %s",
  (_name, numbers) => {
    const folder = "packages/features/some-long-name/another-folder/components";
    const paths = Array.from(
      { length: 200 },
      (_, i) => `${folder}/${i}-folder/part/component-${i}`,
    );
    const files = SECTIONS.flatMap((section) =>
      paths.map((path) => ({
        path: `${section}/${path}.tsx`,
        lines: numbers.length,
        section,
      })),
    );
    const hits = chooseHits(files, SECTIONS, undefined, ({ path, section }) =>
      numbers.map((line) => ({
        ...hit(line, `HIT${"a".repeat(127)}`),
        file_path: path,
        section,
        cut: { column_start: 50, line_length: 5_000 },
        symbol: {
          ...save,
          name: `useSomeLongFunctionName${line}`,
          line_start: 9_000,
          line_end: 20_000,
        },
      })),
    );
    const names = paths.slice(0, 9);
    const text = formatSearchResult(
      {
        ...nothing,
        lines: 1_200,
        files: 600,
        shown: hits.length,
        sections: countSections(files, hits),
        hits,
        left_out: {
          ...nothing.left_out,
          binary: 294,
          repositories: names,
          generated: names,
        },
      },
      request,
    );
    expect(hits.length).toBeGreaterThan(20);
    expect(text.length).toBeLessThan(10_000);
  },
);

test("a text that is only in generated files isn't called built from parts", () => {
  const { left_out } = nothing;
  const result = {
    ...nothing,
    left_out: { ...left_out, generated: ["x.min.js"] },
  };
  expect(formatSearchResult(result, request)).toBe(
    lines(
      'No line contains "HIT". Searched 1,234 text files, case-sensitive.',
      "",
      "Only in generated files: x.min.js",
    ),
  );
});
