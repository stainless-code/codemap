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
