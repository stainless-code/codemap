import { expect, test } from "bun:test";

import type { SearchHit, SearchRequest, SearchResult } from "./text-search";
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
    generated: [],
    too_big: [],
    unreadable: [],
    too_slow: [],
  },
  unparsed: [],
};

const all = { lines: 0, files: 0, folders: [] };

const save = {
  name: "save",
  full_name: "Store.save",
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
      "  Store.save  3-9",
      "    4: HIT();",
      "    5: x(HIT);",
      "",
      "Callers of a function: codemap impact <name> --in <file>",
    ),
  );
});

test("a line that names its function itself needs no heading", () => {
  const go = { ...save, name: "go", full_name: "go", kind: "function" };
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
    "  Store.save  20-9",
    "    20: save(HIT) {",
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
      "  Store.save  3-9",
      "    5: HIT",
      "    +7 more here: 6, 7, 8, 9, 10, …",
      "  not shown: 11,999 lines in 60 files: src/a 11,000, other folders 999",
      "",
      "other files: 345 lines in 7 files",
      "",
      "Callers of a function: codemap impact <name> --in <file>",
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
      "Not searched: 1 binary file; other Git repositories: lib/x.",
    ),
  );
});

test("files that weren't searched are named, also beside hits", () => {
  const result = found([hit(1, "HIT")], {
    unparsed: ["a.ts"],
    left_out: {
      binary: 9,
      repositories: ["lib/x"],
      generated: ["1.js", "2.js", "3.js", "4.js"],
      too_big: ["big.sql"],
      unreadable: ["locked"],
      too_slow: ["slow.txt"],
    },
  });
  expect(formatSearchResult(result, request).split("\n").slice(2)).toEqual([
    "a.ts  (syntax error: functions unknown)",
    "  1: HIT",
    "",
    "Also in generated files: 1.js, 2.js, 3.js and 1 more",
    "Not searched, too big: big.sql",
    "Not searched, can't be read: locked",
    "Not searched, the expression takes too long there: slow.txt",
  ]);
});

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
