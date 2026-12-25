import { sumTokens } from "./copy-lines";
import type { CopyLines } from "./copy-lines";
import { withEqualLinesBetween } from "./equal-lines";
import { LinePairs, MatchedLines } from "./line-pairs";
import type { Pair } from "./line-pairs";
import { endOf, wholeRuns } from "./whole-runs";

export interface CopySide {
  firstLine: number;
  lastLine: number;
  startLine: number;
  endLine: number;
  size: number;
}

export interface Copy {
  a: CopySide;
  b: CopySide;
  tokens: number;
  similarity: number;
  changedNames: number;
  changedValues: number;
  changedContent: number;
  pairs: readonly Pair[];
}

export const MIN_COPY_TOKENS = 50;
export const MIN_SIMILARITY = 0.7;
export const OTHER_CONTENT_FROM = 0.1;
const MIN_LOGIC = 4;
const MAX_LOSS = 50;
const MAX_SKIPPED_LINES = 8;
const MIN_TOKENS_AFTER_SKIP = 4;

const FEWEST_SKIPS_FIRST = Array.from(
  { length: (MAX_SKIPPED_LINES + 1) ** 2 },
  (_, at): Pair => [
    at % (MAX_SKIPPED_LINES + 1),
    Math.floor(at / (MAX_SKIPPED_LINES + 1)),
  ],
).toSorted((x, y) => x[0] + x[1] - (y[0] + y[1]));
const SKIPS_IN_A = Uint8Array.from(FEWEST_SKIPS_FIRST, ([inA]) => inA);
const SKIPS_IN_B = Uint8Array.from(FEWEST_SKIPS_FIRST, ([, inB]) => inB);

function endOfSurroundingBlock(lines: CopyLines, line: number): number {
  const parent = lines.parents[line]!;
  return parent === -1 ? lines.hashes.length : lines.lastInside[parent]! + 1;
}

const reachesTokens = (lines: CopyLines, from: number, to: number): boolean =>
  sumTokens(lines, from, to) >= MIN_COPY_TOKENS;

function rangeOf(lines: CopyLines, first: number, last: number): CopySide {
  const lastLine = lines.lastInside[last]!;
  return {
    firstLine: first,
    lastLine,
    startLine: lines.startLines[first]!,
    endLine: lines.endLines[last]!,
    size: sumTokens(lines, first, lastLine + 1),
  };
}

class DifferentPairs {
  count = 0;
  readonly #known = new Map<number, Set<number>>();

  add([a, b]: Pair): void {
    const known = this.#known.get(a);
    if (known?.has(b)) return;
    if (known) known.add(b);
    else this.#known.set(a, new Set([b]));
    this.count++;
  }
}

function countEqualCode(lines: LinePairs, pairs: readonly Pair[]) {
  const different = new Set<number>();
  const changedNames = new DifferentPairs();
  const changedValues = new DifferentPairs();
  const all = { tokens: 0, matched: 0 };
  const equal = { tokens: 0, matched: 0 };
  let [matched, logic] = [0, 0];
  for (const pair of pairs) {
    const line = pair[0];
    const tokens = lines.a.tokens[line]!;
    const values = lines.changedValues(pair);
    const namesBefore = changedNames.count;
    for (const changed of lines.changedNames(pair)) changedNames.add(changed);
    const newNames = changedNames.count - namesBefore;
    for (const changed of values) changedValues.add(changed);
    const hasOtherValues = values.length > 0;
    const countedOnce = hasOtherValues
      ? lines.a.hashes[line]!
      : lines.a.texts[line]!;
    const newTokens = different.has(countedOnce) ? 0 : tokens;
    if (newTokens > 0) logic += lines.a.logic[line]!;
    different.add(countedOnce);
    matched += tokens;
    all.tokens += newTokens;
    all.matched += tokens - values.length;
    if (hasOtherValues) continue;
    equal.tokens += Math.max(0, newTokens - newNames);
    equal.matched += tokens - newNames;
  }
  return {
    all,
    equal,
    matched,
    logic,
    changedNames: changedNames.count,
    changedValues: changedValues.count,
  };
}

const canBeEnough = (matched: number, a: CopySide, b: CopySide): boolean =>
  matched >= MIN_COPY_TOKENS &&
  matched / Math.max(a.size, b.size) >= MIN_SIMILARITY;

function describe(
  lines: LinePairs,
  pairs: readonly Pair[],
  a: CopySide,
  b: CopySide,
): Copy | undefined {
  let possible = 0;
  for (const [line] of pairs) possible += lines.a.tokens[line]!;
  if (!canBeEnough(possible, a, b)) return undefined;
  const counts = countEqualCode(lines, pairs);
  const isPlainData = counts.logic < MIN_LOGIC;
  const { tokens, matched } = isPlainData ? counts.equal : counts.all;
  const similarity = matched / Math.max(a.size, b.size);
  if (tokens < MIN_COPY_TOKENS || similarity < MIN_SIMILARITY) return undefined;
  return {
    a,
    b,
    tokens,
    similarity,
    changedNames: counts.changedNames,
    changedValues: counts.changedValues,
    changedContent: counts.changedValues / counts.matched,
    pairs,
  };
}

class Comparison {
  readonly #lines: LinePairs;
  readonly #traced = new Set<number>();

  constructor(lines: LinePairs) {
    this.#lines = lines;
  }

  traceBackOnce(start: Pair): Pair | undefined {
    let earliest = start;
    for (;;) {
      const key = this.#lines.key(...earliest);
      if (this.#traced.has(key)) return undefined;
      this.#traced.add(key);
      const previous = this.#previousPair(earliest);
      if (previous === undefined) return earliest;
      earliest = previous;
    }
  }

  hasEnoughCodeAfter(start: Pair): boolean {
    const [endA, endB] = this.#endsWithoutOverlap(start);
    return (
      reachesTokens(this.#lines.a, start[0], endA) &&
      reachesTokens(this.#lines.b, start[1], endB)
    );
  }

  compareFrom(start: Pair): { pairs: readonly Pair[]; copies: Copy[] } {
    const lines = this.#lines;
    const followed = this.#follow(start);
    const shortlyAfter = this.#shortlyAfter(followed.at(-1)!);
    const pairs = withEqualLinesBetween(lines, followed, shortlyAfter);
    const copies: Copy[] = [];
    for (const { pairs: inRun, last } of wholeRuns(lines, pairs)) {
      const [first, end] = [inRun[0]!, endOf(lines, last)];
      const isPart = copies.some((copy) => holds(copy, first));
      if (isPart || !reachesTokens(lines.a, first[0], end[0])) continue;
      const a = rangeOf(lines.a, first[0], last[0]);
      const b = rangeOf(lines.b, first[1], last[1]);
      if (!canBeEnough(Math.min(a.size, b.size), a, b)) continue;
      const all = withEqualLinesBetween(lines, inRun, end);
      const copy = describe(lines, all, a, b);
      if (copy) copies.push(copy);
    }
    return { pairs, copies };
  }

  #follow(start: Pair): Pair[] {
    const { a: linesA, b: linesB } = this.#lines;
    const matched = new MatchedLines(this.#lines, start, {
      canMoveInList: false,
    });
    const pairs: Pair[] = [];
    const ends = this.#endsWithoutOverlap(start);
    let [score, bestScore] = [0, 0];
    let [a, b] = start;
    for (;;) {
      const next = this.#nextPair([a, b], ends, matched);
      if (next === undefined) return pairs;
      matched.add(next);
      pairs.push(next);
      const skipped = Math.max(
        sumTokens(linesA, a, next[0]),
        sumTokens(linesB, b, next[1]),
      );
      const changed = this.#lines.countChangedValues(...next);
      score += linesA.tokens[next[0]]! - changed - skipped;
      bestScore = Math.max(bestScore, score);
      if (score < bestScore - MAX_LOSS) return pairs;
      [a, b] = [next[0] + 1, next[1] + 1];
    }
  }

  #shortlyAfter([a, b]: Pair): Pair {
    const { a: linesA, b: linesB } = this.#lines;
    return [
      Math.min(a + 1 + MAX_SKIPPED_LINES, endOfSurroundingBlock(linesA, a)),
      Math.min(b + 1 + MAX_SKIPPED_LINES, endOfSurroundingBlock(linesB, b)),
    ];
  }

  #endsWithoutOverlap([a, b]: Pair): Pair {
    const { a: linesA, b: linesB, isSameFile } = this.#lines;
    const endA = endOfSurroundingBlock(linesA, a);
    return [
      isSameFile ? Math.min(endA, b) : endA,
      endOfSurroundingBlock(linesB, b),
    ];
  }

  #nextPair(
    [fromA, fromB]: Pair,
    [endA, endB]: Pair,
    matched: MatchedLines,
  ): Pair | undefined {
    const { hashes: hashesA, tokens } = this.#lines.a;
    const { hashes: hashesB } = this.#lines.b;
    for (let skip = 0; skip < SKIPS_IN_A.length; skip++) {
      const a = fromA + SKIPS_IN_A[skip]!;
      const b = fromB + SKIPS_IN_B[skip]!;
      if (a >= endA || b >= endB || hashesA[a] !== hashesB[b]) continue;
      if (skip > 0 && tokens[a]! < MIN_TOKENS_AFTER_SKIP) continue;
      if (matched.fits(a, b)) return [a, b];
    }
    return undefined;
  }

  #previousPair([fromA, fromB]: Pair): Pair | undefined {
    const { a: linesA, b: linesB } = this.#lines;
    const { hashes: hashesA, tokens } = linesA;
    const { hashes: hashesB } = linesB;
    for (let skip = 0; skip < SKIPS_IN_A.length; skip++) {
      const a = fromA - 1 - SKIPS_IN_A[skip]!;
      const b = fromB - 1 - SKIPS_IN_B[skip]!;
      if (a < 0 || b < 0 || hashesA[a] !== hashesB[b]) continue;
      if (skip > 0 && tokens[a]! < MIN_TOKENS_AFTER_SKIP) continue;
      const leadsOn =
        endOfSurroundingBlock(linesA, a) > fromA &&
        endOfSurroundingBlock(linesB, b) > fromB;
      if (leadsOn) return [a, b];
    }
    const [a, b] = [linesA.parents[fromA]!, linesB.parents[fromB]!];
    const areEqual = a >= 0 && b >= 0 && this.#lines.areEqual(a, b);
    return areEqual ? [a, b] : undefined;
  }
}

export const hasOtherContent = ({ changedContent }: Copy): boolean =>
  changedContent >= OTHER_CONTENT_FROM;

const isInside = (line: number, side: CopySide): boolean =>
  line >= side.firstLine && line <= side.lastLine;

const isWithin = (inner: CopySide, outer: CopySide): boolean =>
  isInside(inner.firstLine, outer) && isInside(inner.lastLine, outer);

const holds = ({ a, b }: Copy, pair: Pair): boolean =>
  isInside(pair[0], a) && isInside(pair[1], b);

const contains = (outer: Copy, inner: Copy): boolean =>
  isWithin(inner.a, outer.a) && isWithin(inner.b, outer.b);

export function copiesBetween(
  a: CopyLines,
  b: CopyLines,
  starts: readonly Pair[],
): Copy[] {
  const lines = new LinePairs(a, b);
  const comparison = new Comparison(lines);
  const copies: Copy[] = [];
  const followed = new Set<number>();
  const follow = (from: Pair): boolean => {
    if (!comparison.hasEnoughCodeAfter(from)) return false;
    const { pairs, copies: found } = comparison.compareFrom(from);
    copies.push(
      ...found.filter((copy) => !copies.some((known) => contains(known, copy))),
    );
    const isFound = found.length > 0;
    const compared = isFound ? found.flatMap((copy) => copy.pairs) : pairs;
    for (const pair of compared) followed.add(lines.key(...pair));
    return isFound;
  };
  const isDone = (start: Pair): boolean =>
    followed.has(lines.key(...start)) ||
    copies.some((copy) => holds(copy, start));
  const fromTheTop = starts.toSorted((x, y) => x[0] - y[0] || x[1] - y[1]);
  for (const start of fromTheTop) {
    if (isDone(start)) continue;
    const beginning = comparison.traceBackOnce(start) ?? start;
    const isFound = follow(beginning);
    const isStart = beginning[0] === start[0] && beginning[1] === start[1];
    if (!isStart && !(isFound && isDone(start))) follow(start);
  }
  return copies;
}

export function copiesOfWhole(
  whole: CopyLines,
  other: CopyLines,
  starts: readonly Pair[],
): Copy[] {
  return copiesBetween(whole, other, starts).flatMap(
    (copy) => asCopyOfWhole(whole, other, copy) ?? [],
  );
}

export function asCopyOfWhole(
  whole: CopyLines,
  other: CopyLines,
  { pairs, b }: Pick<Copy, "pairs" | "b">,
): Copy | undefined {
  const all = rangeOf(whole, 0, whole.parents.lastIndexOf(-1));
  return describe(new LinePairs(whole, other), pairs, all, b);
}
