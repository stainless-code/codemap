import { expect, it } from "bun:test";

import { formatImpact } from "./impact-text";

const place = {
  caller_name: "run",
  callee_name: "any.save",
  file_path: "run.ts",
  line_start: 4,
  calls: 1,
  may_call: ["save"],
};

it.each([
  [["more.ts:1,2"], "and 11 more, first more.ts:1,2"],
  [undefined, "and 11 more"],
])("counts the places that %p leaves out", (more_places, expected) => {
  const text = formatImpact({
    answer: "An answer.",
    target: { kind: "symbol", name: "save", matched_in: ["save.ts"] },
    direction: "up",
    via: ["calls"],
    depth_limit: 3,
    matches: [],
    summary: {
      nodes: 0,
      max_depth_reached: 0,
      by_kind: {},
      terminated_by: "callers_may_be_missing",
    },
    possible_calls: {
      total: 12,
      direct: 12,
      places: [place],
      ...(more_places && { more_places }),
    },
  });
  expect(text.split("\n").at(-1)).toBe(expected);
});

it("says 1 file, not 1 files", () => {
  const imported = (files: number) => ({
    name: "save",
    first_import: "run.ts:1",
    files,
  });
  const text = formatImpact({
    answer: "An answer.",
    target: { kind: "symbol", name: "save", matched_in: ["save.ts"] },
    direction: "up",
    via: ["calls"],
    depth_limit: 3,
    matches: [],
    summary: {
      nodes: 0,
      max_depth_reached: 0,
      by_kind: {},
      terminated_by: "callers_may_be_missing",
    },
    not_checked: {
      in_components: [imported(1), imported(2)],
      imports_to_no_file: [imported(1), imported(2)],
    },
  });
  expect(text.match(/imported by \d+ files? /g)).toEqual([
    "imported by 1 file ",
    "imported by 2 files ",
    "imported by 1 file ",
    "imported by 2 files ",
  ]);
});

it("says 1 use, not 1 uses", () => {
  const text = formatImpact({
    answer: "An answer.",
    target: { kind: "symbol", name: "save", matched_in: ["save.ts"] },
    direction: "up",
    via: ["calls"],
    depth_limit: 3,
    matches: [],
    summary: {
      nodes: 0,
      max_depth_reached: 0,
      by_kind: {},
      terminated_by: "not_everything_checked",
    },
    not_checked: {
      same_name: [
        { name: "one", uses: 1 },
        { name: "two", uses: 2 },
        { name: "many", uses: 100, more_uses: true },
      ],
    },
  });
  expect(text.match(/\S+ uses? of/g)).toEqual([
    "1 use of",
    "2 uses of",
    "100+ uses of",
  ]);
});
