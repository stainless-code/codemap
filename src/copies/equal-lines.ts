import type { CopyLines } from "./copy-lines";
import { MatchedLines } from "./line-pairs";
import type { LinePairs, Pair } from "./line-pairs";

const MAX_COMPARED_LINES = 1_000_000;
const MAX_REPEATS = 20;

function slotTowards(
  { parents, slots, lastInside }: CopyLines,
  outer: number,
  line: number,
): number | undefined {
  if (lastInside[outer]! < line) return undefined;
  let inner = line;
  while (parents[inner] !== outer) inner = parents[inner]!;
  return slots[inner];
}

function areAroundTheSame(
  lines: LinePairs,
  [a, b]: Pair,
  pairs: readonly Pair[],
  from: number,
): boolean {
  for (let at = from; at < pairs.length; at++) {
    const [laterA, laterB] = pairs[at]!;
    const slotA = slotTowards(lines.a, a, laterA);
    const slotB = slotTowards(lines.b, b, laterB);
    if (slotA !== slotB) return false;
    if (slotA === undefined) return true;
  }
  return true;
}

function worthOfPairs(
  lines: LinePairs,
  [fromA, fromB]: Pair,
  [toA, toB]: Pair,
  isAllowed: (pair: Pair) => boolean,
): Float64Array | undefined {
  let worth: Float64Array | undefined;
  const countB = toB - fromB;
  for (let a = fromA; a < toA; a++) {
    for (let b = fromB; b < toB; b++) {
      const pair: Pair = [a, b];
      if (!lines.areEqual(pair) && !lines.haveSameText(pair)) continue;
      if (!isAllowed(pair)) continue;
      worth ??= new Float64Array((toA - fromA) * countB);
      const changed = lines.changedValues(pair).length;
      worth[(a - fromA) * countB + b - fromB] =
        lines.a.tokens[a]! + 1 - changed / 1000;
    }
  }
  return worth;
}

function bestPath(
  worth: Float64Array,
  countA: number,
  countB: number,
  [beginA, beginB]: Pair,
): Pair[] {
  const width = countB + 1;
  const best = new Float64Array((countA + 1) * width);
  for (let a = countA - 1; a >= beginA; a--) {
    for (let b = countB - 1; b >= beginB; b--) {
      best[a * width + b] = Math.max(
        best[(a + 1) * width + b]!,
        best[a * width + b + 1]!,
        best[(a + 1) * width + b + 1]! + worth[a * countB + b]!,
      );
    }
  }
  const path: Pair[] = [];
  for (let [a, b] = [beginA, beginB]; a < countA && b < countB;) {
    const here = best[a * width + b]!;
    const own = worth[a * countB + b]!;
    if (own > 0 && here === best[(a + 1) * width + b + 1]! + own) {
      path.push([a++, b++]);
    } else if (here === best[(a + 1) * width + b]) a++;
    else b++;
  }
  return path;
}

function addEqualLines(
  lines: LinePairs,
  from: Pair,
  to: Pair,
  isAllowed: (pair: Pair) => boolean,
  add: (pair: Pair) => boolean,
): void {
  const [countA, countB] = [to[0] - from[0], to[1] - from[1]];
  if (countA * countB > MAX_COMPARED_LINES) return;
  const worth = worthOfPairs(lines, from, to, isAllowed);
  if (worth === undefined) return;
  let begin: Pair = [0, 0];
  for (let repeats = 0; repeats < MAX_REPEATS; repeats++) {
    const path = bestPath(worth, countA, countB, begin);
    const unusable = path.find(([a, b]) => {
      if (!add([from[0] + a, from[1] + b])) return true;
      begin = [a + 1, b + 1];
      return false;
    });
    if (unusable === undefined) return;
    worth[unusable[0] * countB + unusable[1]] = 0;
  }
}

export function withEqualLinesBetween(
  lines: LinePairs,
  pairs: readonly Pair[],
  end: Pair,
): Pair[] {
  const matched = new MatchedLines(lines, pairs[0]!);
  const all: Pair[] = [];
  const add = (pair: Pair): void => {
    matched.add(pair);
    all.push(pair);
  };
  let next = pairs[0]!;
  for (const [at, pair] of [...pairs, end].entries()) {
    const isAllowed = (between: Pair): boolean =>
      areAroundTheSame(lines, between, pairs, at);
    addEqualLines(lines, next, pair, isAllowed, (between) => {
      const isUsable = matched.fits(between);
      if (isUsable) add(between);
      return isUsable;
    });
    if (pair !== end) add(pair);
    next = [pair[0] + 1, pair[1] + 1];
  }
  return all;
}
