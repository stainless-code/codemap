import { expect, it } from "bun:test";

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
