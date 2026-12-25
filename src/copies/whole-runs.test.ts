import { expect, it } from "bun:test";

import { copyLinesFrom } from "../test-helpers/copies";
import { LinePairs, MatchedLines } from "./line-pairs";
import { wholeRuns } from "./whole-runs";

const large = (name: string): string => `${name}(a, b, c, d, e, f, g)`;

it("starts no run with code and the code around it", () => {
  const lines = copyLinesFrom(
    "if (a(b, c, d, e)) { if (a(b, c, d, e)) { b(); } }",
  );
  expect(wholeRuns(new LinePairs(lines, lines), [[0, 1]])).toEqual([]);
});

it("makes no run of the items of a list", () => {
  const list = copyLinesFrom(`run(${large("x")}, ${large("y")});`);
  const block = copyLinesFrom(`${large("x")}; ${large("y")};`);
  const lengthsIn = (lines: LinePairs, first: number): number[] =>
    wholeRuns(lines, [
      [first, first],
      [first + 1, first + 1],
    ]).map(({ pairs }) => pairs.length);
  expect(lengthsIn(new LinePairs(list, { ...list }), 1)).toEqual([1, 1]);
  expect(lengthsIn(new LinePairs(block, { ...block }), 0)).toEqual([2]);
});

it("lets an item move in its list only when that is wanted", () => {
  const lines = new LinePairs(
    copyLinesFrom(`run(${large("x")}, ${large("y")});`),
    copyLinesFrom(`run(${large("y")}, ${large("x")});`),
  );
  const fits = (canMoveInList: boolean): boolean => {
    const matched = new MatchedLines(lines, [0, 0], { canMoveInList });
    matched.add([0, 0]);
    return matched.fits(1, 2);
  };
  expect([fits(false), fits(true)]).toEqual([false, true]);
});
