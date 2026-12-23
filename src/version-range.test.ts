import { expect, it } from "bun:test";

import { satisfiesRange } from "./version-range";

it.each([
  ["*", "1.2.3", true],
  ["", "1.2.3", true],
  ["*", "1.0.0-beta.1", true],
  ["1.2.3", "1.2.3", true],
  ["1.2.3", "1.2.4", false],
  ["=1.2.3", "1.2.3", true],
  ["v1.2.3", "1.2.3", true],
  ["1", "1.9.0", true],
  ["1.x", "1.9.0", true],
  ["1.2", "1.3.0", false],
  ["1.2.*", "1.2.9", true],
  ["^1.2.3", "1.9.0", true],
  ["^1.2.3", "1.2.2", false],
  ["^1.2.3", "2.0.0", false],
  ["^0.2.3", "0.2.9", true],
  ["^0.2.3", "0.3.0", false],
  ["^0.0.3", "0.0.4", false],
  ["^0", "0.9.0", true],
  ["~1.2.3", "1.2.9", true],
  ["~1.2.3", "1.3.0", false],
  ["~1", "1.9.0", true],
  [">=1.2.0", "3.0.0", true],
  [">= 1.2.0 < 2", "1.9.9", true],
  [">=1.2.0 <2.0.0", "2.0.0", false],
  [">1", "1.5.0", false],
  ["<=1.2", "1.2.9", true],
  ["^1.0.0 || ^2.0.0", "2.4.0", true],
  ["^1.0.0 || ^2.0.0", "3.0.0", false],
  ["^1.0.0", "1.1.0-beta.1", false],
  ["1.1.0-beta.1", "1.1.0-beta.1", true],
  ["latest", "1.0.0", false],
  ["npm:other@1.0.0", "1.0.0", false],
  ["1.0.0 - 2.0.0", "1.5.0", false],
])("range %p, version %p: %p", (range, version, expected) => {
  expect(satisfiesRange(version, range)).toBe(expected);
});
