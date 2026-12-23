import { expect, it } from "bun:test";

import { httpNotes } from "./answer-notes";

const actions = (count: number) =>
  Array.from({ length: count }, (_, i) => ({
    type: `review-${i}`,
    description: "Look at it. ".repeat(20),
  }));

const headerOf = (count: number) =>
  new Map(httpNotes({ actions: actions(count) })).get("X-Codemap-Actions");

it("shortens actions that are too long for a header, and leaves them out at last", () => {
  expect(headerOf(1)).toContain("Look");
  expect(headerOf(200)).not.toContain("Look");
  expect(headerOf(200)!.length).toBeLessThanOrEqual(8192);
  expect(headerOf(2000)).toBeUndefined();
});
