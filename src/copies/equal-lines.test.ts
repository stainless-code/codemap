import { expect, it } from "bun:test";

import { copyLinesFrom } from "../test-helpers/copies";
import { CopyLineWriter } from "./copy-lines";
import type { CopyLines } from "./copy-lines";
import { withEqualLinesBetween } from "./equal-lines";
import { LinePairs } from "./line-pairs";
import type { Pair } from "./line-pairs";

interface Line {
  word: string;
  value: string;
}

const START: Line = { word: "start", value: "" };

function linesOf(code: readonly Line[]): CopyLines {
  const writer = new CopyLineWriter((line) => line);
  writer.scopeOfNames(0, 0, () => {
    for (const [at, { word, value }] of [START, ...code].entries()) {
      writer.line(at, at, () => {
        writer.token(word);
        writer.value("text", value);
      });
    }
  });
  return writer.finish();
}

function mostEqualLines(a: readonly Line[], b: readonly Line[]): Pair[] {
  const worthOf = (x: Line, y: Line): number =>
    x.word === y.word ? 3 - (x.value === y.value ? 0 : 1 / 1000) : 0;
  const best = Array.from({ length: a.length + 1 }, () =>
    b.concat(START).map(() => 0),
  );
  for (let x = a.length - 1; x >= 0; x--) {
    for (let y = b.length - 1; y >= 0; y--) {
      best[x]![y] = Math.max(
        best[x + 1]![y]!,
        best[x]![y + 1]!,
        best[x + 1]![y + 1]! + worthOf(a[x]!, b[y]!),
      );
    }
  }
  const pairs: Pair[] = [];
  for (let [x, y] = [0, 0]; x < a.length && y < b.length;) {
    const worth = worthOf(a[x]!, b[y]!);
    if (worth > 0 && best[x]![y] === best[x + 1]![y + 1]! + worth) {
      pairs.push([++x, ++y]);
    } else if (best[x]![y] === best[x + 1]![y]) x++;
    else y++;
  }
  return pairs;
}

it("matches as much code as possible, and skips lines of the first place first", () => {
  let state = 1;
  const random = (below: number): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * below);
  };
  const randomCode = (): Line[] =>
    Array.from({ length: random(9) }, () => ({
      word: "abcdef"[random(6)]!,
      value: "xy"[random(2)]!,
    }));
  for (let round = 0; round < 500; round++) {
    const [a, b] = [randomCode(), randomCode()];
    const lines = new LinePairs(linesOf(a), linesOf(b));
    const end: Pair = [a.length + 1, b.length + 1];
    const [, ...pairs] = withEqualLinesBetween(lines, [[0, 0]], end);
    expect(pairs).toEqual(mostEqualLines(a, b));
  }
});

it("doesn't match a line of a file with itself", () => {
  const line: Line = { word: "a", value: "x" };
  const lines = linesOf([START, START, line, line, line]);
  const pairs = withEqualLinesBetween(
    new LinePairs(lines, lines),
    [[0, 1]],
    [6, 6],
  );
  expect(pairs).toEqual([
    [0, 1],
    [1, 2],
    [3, 4],
    [4, 5],
  ]);
});

it.each([30, 300])(
  "finds equal lines after %d lines whose names don't fit",
  (count) => {
    const linesWith = (line: string) =>
      copyLinesFrom(`function run(x, y, z) {
        use(x, y, z);
        ${line.repeat(count)}
        z = z;
        z = z;
      }`);
    const lines = new LinePairs(linesWith("x = y;"), linesWith("y = x;"));
    const start: Pair[] = [
      [0, 0],
      [1, 1],
    ];
    const end: Pair = [count + 4, count + 4];
    expect(withEqualLinesBetween(lines, start, end)).toEqual([
      ...start,
      [count + 2, count + 2],
      [count + 3, count + 3],
    ]);
  },
);
