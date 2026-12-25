import { sumTokens } from "./copy-lines";
import type { CopyLines } from "./copy-lines";
import { withEqualLinesBetween } from "./equal-lines";
import { LinePairs, MatchedLines } from "./line-pairs";
import type { Pair } from "./line-pairs";
import { wholeRuns } from "./whole-runs";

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

const FEWEST_SKIPS_FIRST: Pair[] = Array.from(
  { length: (MAX_SKIPPED_LINES + 1) ** 2 },
  (_, at): Pair => [
    at % (MAX_SKIPPED_LINES + 1),
    Math.floor(at / (MAX_SKIPPED_LINES + 1)),
  ],
).toSorted((x, y) => x[0] + x[1] - (y[0] + y[1]));

function endOfSurroundingBlock(lines: CopyLines, line: number): number {
  const parent = lines.parents[line]!;
  return parent === -1 ? lines.hashes.length : lines.lastInside[parent]! + 1;
}

function reachesTokens(lines: CopyLines, from: number, to: number): boolean {
  let tokens = 0;
  for (let at = from; at < to; at++) {
    tokens += lines.tokens[at]!;
    if (tokens >= MIN_COPY_TOKENS) return true;
  }
  return false;
}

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

function countEqualCode(lines: LinePairs, pairs: readonly Pair[]) {
  const different = new Set<number>();
  const changedNames = new Set<string>();
  const changedValues = new Set<string>();
  const all = { tokens: 0, matched: 0 };
  const equal = { tokens: 0, matched: 0 };
  let [matched, logic] = [0, 0];
  for (const pair of pairs) {
    const line = pair[0];
    const tokens = lines.a.tokens[line]!;
    const values = lines.changedValues(pair);
    const namesBefore = changedNames.size;
    for (const [a, b] of lines.changedNames(pair))
      changedNames.add(`${a} ${b}`);
    const newNames = changedNames.size - namesBefore;
    for (const [a, b] of values) changedValues.add(`${a} ${b}`);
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
    changedNames: changedNames.size,
    changedValues: changedValues.size,
  };
}

function describe(
  lines: LinePairs,
  pairs: readonly Pair[],
  a: CopySide,
  b: CopySide,
): Copy | undefined {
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
      const key = this.#lines.key(earliest);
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
      const [first, end] = [inRun[0]!, lines.endOf(last)];
      const isPart = copies.some((copy) => holds(copy, first));
      if (isPart || !reachesTokens(lines.a, first[0], end[0])) continue;
      const all = withEqualLinesBetween(lines, inRun, end);
      const a = rangeOf(lines.a, first[0], last[0]);
      const b = rangeOf(lines.b, first[1], last[1]);
      const copy = describe(lines, all, a, b);
      if (copy) copies.push(copy);
    }
    return { pairs, copies };
  }

  #follow(start: Pair): Pair[] {
    const { a: linesA, b: linesB } = this.#lines;
    const matched = new MatchedLines(this.#lines, start);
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
      const changed = this.#lines.changedValues(next).length;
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
    for (const [skippedA, skippedB] of FEWEST_SKIPS_FIRST) {
      const pair: Pair = [fromA + skippedA, fromB + skippedB];
      if (pair[0] >= endA || pair[1] >= endB) continue;
      if (!this.#canFollow(pair, skippedA + skippedB > 0)) continue;
      if (matched.fits(pair)) return pair;
    }
    return undefined;
  }

  #previousPair([fromA, fromB]: Pair): Pair | undefined {
    const { a: linesA, b: linesB } = this.#lines;
    for (const [skippedA, skippedB] of FEWEST_SKIPS_FIRST) {
      const pair: Pair = [fromA - 1 - skippedA, fromB - 1 - skippedB];
      if (pair[0] < 0 || pair[1] < 0) continue;
      if (!this.#canFollow(pair, skippedA + skippedB > 0)) continue;
      const leadsOn =
        endOfSurroundingBlock(linesA, pair[0]) > fromA &&
        endOfSurroundingBlock(linesB, pair[1]) > fromB;
      if (leadsOn) return pair;
    }
    const parents = this.#lines.parentsOf([fromA, fromB]);
    const areEqual = Math.min(...parents) >= 0 && this.#lines.areEqual(parents);
    return areEqual ? parents : undefined;
  }

  #canFollow(pair: Pair, isAfterSkip: boolean): boolean {
    const { a } = this.#lines;
    const isLargeEnough =
      !isAfterSkip || a.tokens[pair[0]]! >= MIN_TOKENS_AFTER_SKIP;
    return this.#lines.areEqual(pair) && isLargeEnough;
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
    for (const pair of compared) followed.add(lines.key(pair));
    return isFound;
  };
  const isDone = (start: Pair): boolean =>
    followed.has(lines.key(start)) || copies.some((copy) => holds(copy, start));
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
