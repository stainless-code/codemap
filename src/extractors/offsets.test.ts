import { expect, it } from "bun:test";

import { buildLineMap, countLines } from "./offsets";

it.each(["", "a", "a\n", "a\nb\r\n\n"])(
  "countLines counts the lines of the line map for %j",
  (source) => {
    expect(countLines(source)).toBe(buildLineMap(source).length);
  },
);
