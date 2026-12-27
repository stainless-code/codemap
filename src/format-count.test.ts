import { expect, test } from "bun:test";

import { formatCount } from "./format-count";

test.each([0, 7, 999, 1_000, 12_345, 999_999, 1_000_000])(
  "%d has the commas of English",
  (count) => {
    expect(formatCount(count)).toBe(count.toLocaleString("en-US"));
  },
);
