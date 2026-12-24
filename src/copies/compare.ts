import { sumTokens } from "./copy-lines";
import type { CopyLines } from "./copy-lines";
import { Hasher } from "./hasher";

export interface CopySide {
  firstLine: number;
  lastLine: number;
  startLine: number;
  endLine: number;
}

export interface Copy {
  a: CopySide;
  b: CopySide;
  tokens: number;
  logic: number;
  similarity: number;
  changedNames: number;
  changedValues: number;
  changedContent: number;
  changedLines: number;
}

export type Pair = readonly [a: number, b: number];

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

class OneToOneNames {
  readonly #aToB = new Map<number, number>();
  readonly #bToA = new Map<number, number>();

  fit(a: number, b: number): boolean {
    return (this.#aToB.get(a) ?? b) === b && (this.#bToA.get(b) ?? a) === a;
  }

  bind(a: number, b: number): void {
    const previousB = this.#aToB.get(a);
    if (previousB !== undefined) this.#bToA.delete(previousB);
    const previousA = this.#bToA.get(b);
    if (previousA !== undefined) this.#aToB.delete(previousA);
    this.#aToB.set(a, b);
    this.#bToA.set(b, a);
  }
}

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

function countLinesWithTokens(
  lines: CopyLines,
  from: number,
  to: number,
): number {
  let count = 0;
  for (let at = from; at < to; at++) if (lines.tokens[at]! > 0) count++;
  return count;
}

function sideOf(lines: CopyLines, first: number, last: number): CopySide {
  let closed = last;
  for (;;) {
    const parent = lines.parents[closed]!;
    if (parent < first || lines.lastInside[parent] !== last) break;
    closed = parent;
  }
  const isWhole = lines.lastInside[closed] === last;
  return {
    firstLine: first,
    lastLine: last,
    startLine: lines.startLines[first]!,
    endLine: isWhole
      ? lines.endLines[closed]!
      : Math.max(lines.startLines[last]!, lines.startLines[last + 1]! - 1),
  };
}

class Comparison {
  readonly #a: CopyLines;
  readonly #b: CopyLines;
  readonly #traced = new Set<number>();

  constructor(a: CopyLines, b: CopyLines) {
    this.#a = a;
    this.#b = b;
  }

  key([a, b]: Pair): number {
    return a * this.#b.hashes.length + b;
  }

  traceBackOnce(start: Pair): Pair | undefined {
    let earliest = start;
    for (;;) {
      if (this.#traced.has(this.key(earliest))) return undefined;
      this.#traced.add(this.key(earliest));
      const previous = this.#previousPair(earliest);
      if (previous === undefined) return earliest;
      earliest = previous;
    }
  }

  followToBestEnd(start: Pair): Pair[] {
    const names = new OneToOneNames();
    const pairs: Pair[] = [];
    const ends = this.#endsWithoutOverlap(start);
    let [score, bestScore, bestLength] = [0, 0, 0];
    let [a, b] = start;
    for (;;) {
      const next = this.#nextPair([a, b], ends, names);
      if (next === undefined) return pairs.slice(0, bestLength);
      this.#bindUsedThenDeclared(next, names);
      pairs.push(next);
      score +=
        this.#a.tokens[next[0]]! -
        this.#changedValues(next).length -
        Math.max(
          sumTokens(this.#a, a, next[0]),
          sumTokens(this.#b, b, next[1]),
        );
      if (score > bestScore) [bestScore, bestLength] = [score, pairs.length];
      if (score < bestScore - MAX_LOSS) return pairs.slice(0, bestLength);
      [a, b] = [next[0] + 1, next[1] + 1];
    }
  }

  hasEnoughCodeAfter(start: Pair): boolean {
    const [endA, endB] = this.#endsWithoutOverlap(start);
    return (
      reachesTokens(this.#a, start[0], endA) &&
      reachesTokens(this.#b, start[1], endB)
    );
  }

  isLongEnough(pairs: readonly Pair[]): boolean {
    let tokens = 0;
    for (const [a] of pairs) tokens += this.#a.tokens[a]!;
    return tokens >= MIN_COPY_TOKENS;
  }

  describe(pairs: readonly Pair[]): Copy {
    const [firstA, firstB] = pairs[0]!;
    const [lastA, lastB] = pairs.at(-1)!;
    const different = new Set<number>();
    const changedNames = new Set<string>();
    const changedValues = new Set<string>();
    let [matched, tokens, logic, changed, changedLines] = [0, 0, 0, 0, 0];
    let [nextA, nextB] = [firstA, firstB];
    for (const pair of pairs) {
      const [a, b] = pair;
      const changedHere = this.#changedValues(pair);
      const countedOnce =
        changedHere.length === 0
          ? this.#hashWithNamesAndValues(a)
          : this.#a.hashes[a]!;
      matched += this.#a.tokens[a]!;
      if (!different.has(countedOnce)) {
        different.add(countedOnce);
        tokens += this.#a.tokens[a]!;
        logic += this.#a.logic[a]!;
      }
      for (const [nameA, nameB] of this.#names(pair, 0, this.#nameCount(a))) {
        if (nameA !== nameB) changedNames.add(`${nameA} ${nameB}`);
      }
      for (const [valueA, valueB] of changedHere) {
        changedValues.add(`${valueA} ${valueB}`);
      }
      changed += changedHere.length;
      changedLines += Math.max(
        countLinesWithTokens(this.#a, nextA, a),
        countLinesWithTokens(this.#b, nextB, b),
      );
      [nextA, nextB] = [a + 1, b + 1];
    }
    const longerSide = Math.max(
      sumTokens(this.#a, firstA, nextA),
      sumTokens(this.#b, firstB, nextB),
    );
    return {
      a: sideOf(this.#a, firstA, lastA),
      b: sideOf(this.#b, firstB, lastB),
      tokens,
      logic,
      similarity: (matched - changed) / longerSide,
      changedNames: changedNames.size,
      changedValues: changedValues.size,
      changedContent: changedValues.size / matched,
      changedLines,
    };
  }

  #endsWithoutOverlap([a, b]: Pair): Pair {
    const endA = endOfSurroundingBlock(this.#a, a);
    const isSameFile = this.#a === this.#b;
    return [
      isSameFile ? Math.min(endA, b) : endA,
      endOfSurroundingBlock(this.#b, b),
    ];
  }

  #nextPair(
    [fromA, fromB]: Pair,
    [endA, endB]: Pair,
    names: OneToOneNames,
  ): Pair | undefined {
    for (const [skippedA, skippedB] of FEWEST_SKIPS_FIRST) {
      const a = fromA + skippedA;
      const b = fromB + skippedB;
      if (a >= endA || b >= endB) continue;
      if (!this.#isSame(a, b, skippedA + skippedB > 0)) continue;
      if (this.#usedNamesFit([a, b], names)) return [a, b];
    }
    return undefined;
  }

  #previousPair([fromA, fromB]: Pair): Pair | undefined {
    for (const [skippedA, skippedB] of FEWEST_SKIPS_FIRST) {
      const a = fromA - 1 - skippedA;
      const b = fromB - 1 - skippedB;
      if (a < 0 || b < 0) continue;
      if (!this.#isSame(a, b, skippedA + skippedB > 0)) continue;
      const leadsOn =
        endOfSurroundingBlock(this.#a, a) > fromA &&
        endOfSurroundingBlock(this.#b, b) > fromB;
      if (leadsOn) return [a, b];
    }
    return undefined;
  }

  #isSame(a: number, b: number, isAfterSkip: boolean): boolean {
    return (
      this.#a.hashes[a] === this.#b.hashes[b] &&
      (!isAfterSkip || this.#a.tokens[a]! >= MIN_TOKENS_AFTER_SKIP)
    );
  }

  *#names([a, b]: Pair, from: number, to: number): Generator<Pair> {
    const startA = this.#a.nameOffsets[a]!;
    const startB = this.#b.nameOffsets[b]!;
    for (let at = from; at < to; at++) {
      yield [this.#a.names[startA + at]!, this.#b.names[startB + at]!];
    }
  }

  #nameCount(a: number): number {
    return this.#a.nameOffsets[a + 1]! - this.#a.nameOffsets[a]!;
  }

  #usedNamesFit(pair: Pair, names: OneToOneNames): boolean {
    const declared = this.#a.declaredCounts[pair[0]]!;
    const count = this.#nameCount(pair[0]);
    for (const [a, b] of this.#names(pair, declared, count)) {
      if (!names.fit(a, b)) return false;
    }
    return true;
  }

  #bindUsedThenDeclared(pair: Pair, names: OneToOneNames): void {
    const declared = this.#a.declaredCounts[pair[0]]!;
    const count = this.#nameCount(pair[0]);
    for (const [a, b] of this.#names(pair, declared, count)) names.bind(a, b);
    for (const [a, b] of this.#names(pair, 0, declared)) names.bind(a, b);
  }

  #hashWithNamesAndValues(a: number): number {
    const hasher = new Hasher().number(this.#a.hashes[a]!);
    const { nameOffsets, names, valueOffsets, values } = this.#a;
    for (let at = nameOffsets[a]!; at < nameOffsets[a + 1]!; at++) {
      hasher.number(names[at]!);
    }
    for (let at = valueOffsets[a]!; at < valueOffsets[a + 1]!; at++) {
      hasher.number(values[at]!);
    }
    return hasher.bits53();
  }

  #changedValues([a, b]: Pair): Pair[] {
    const startA = this.#a.valueOffsets[a]!;
    const startB = this.#b.valueOffsets[b]!;
    const count = this.#a.valueOffsets[a + 1]! - startA;
    const changed: Pair[] = [];
    for (let at = 0; at < count; at++) {
      const valueA = this.#a.values[startA + at]!;
      const valueB = this.#b.values[startB + at]!;
      if (valueA !== valueB) changed.push([valueA, valueB]);
    }
    return changed;
  }
}

function isCopy({ tokens, similarity, logic, changedValues }: Copy): boolean {
  const isPlainData = logic < MIN_LOGIC;
  const hasOtherData = isPlainData && changedValues > 0;
  return (
    tokens >= MIN_COPY_TOKENS && similarity >= MIN_SIMILARITY && !hasOtherData
  );
}

export const hasOtherContent = ({ changedContent }: Copy): boolean =>
  changedContent >= OTHER_CONTENT_FROM;

const isInside = (line: number, side: CopySide): boolean =>
  line >= side.firstLine && line <= side.lastLine;

export function copiesBetween(
  a: CopyLines,
  b: CopyLines,
  starts: readonly Pair[],
): Copy[] {
  const comparison = new Comparison(a, b);
  const copies: Copy[] = [];
  const followed = new Set<number>();
  const follow = (from: Pair): void => {
    if (!comparison.hasEnoughCodeAfter(from)) return;
    const pairs = comparison.followToBestEnd(from);
    for (const pair of pairs) followed.add(comparison.key(pair));
    if (!comparison.isLongEnough(pairs)) return;
    const copy = comparison.describe(pairs);
    if (isCopy(copy)) copies.push(copy);
  };
  const isDone = (start: Pair): boolean =>
    followed.has(comparison.key(start)) ||
    copies.some(
      (copy) => isInside(start[0], copy.a) && isInside(start[1], copy.b),
    );
  const fromTheTop = starts.toSorted((x, y) => x[0] - y[0] || x[1] - y[1]);
  for (const start of fromTheTop) {
    if (isDone(start)) continue;
    const beginning = comparison.traceBackOnce(start);
    if (beginning) follow(beginning);
    if (!isDone(start)) follow(start);
  }
  return copies;
}
