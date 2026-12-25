import { sumTokens } from "./copy-lines";
import type { CopyLines } from "./copy-lines";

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
  similarity: number;
  changedNames: number;
  changedValues: number;
  changedContent: number;
  pairs: readonly Pair[];
}

export type Pair = readonly [a: number, b: number];

export const MIN_COPY_TOKENS = 50;
export const MIN_SIMILARITY = 0.7;
export const OTHER_CONTENT_FROM = 0.1;
const MIN_LOGIC = 4;
const MAX_LOSS = 50;
const COST_OF_EXTRA_CODE = 0.5;
const MAX_SKIPPED_LINES = 8;
const MIN_TOKENS_AFTER_SKIP = 4;
const MAX_COMPARED_LINES = 1_000_000;
const MAX_REPEATS = 20;

const NOTHING: Pair[] = [];

const FEWEST_SKIPS_FIRST: Pair[] = Array.from(
  { length: (MAX_SKIPPED_LINES + 1) ** 2 },
  (_, at): Pair => [
    at % (MAX_SKIPPED_LINES + 1),
    Math.floor(at / (MAX_SKIPPED_LINES + 1)),
  ],
).toSorted((x, y) => x[0] + x[1] - (y[0] + y[1]));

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

const rangeOf = (lines: CopyLines, first: number, last: number): CopySide => ({
  firstLine: first,
  lastLine: lines.lastInside[last]!,
  startLine: lines.startLines[first]!,
  endLine: lines.endLines[last]!,
});

interface WholeRun {
  from: number;
  last: number;
  score: number;
}

class MatchedLines {
  readonly #a: CopyLines;
  readonly #b: CopyLines;
  readonly #start: Pair;
  readonly #aToB = new Map<number, number>();
  readonly #matchedB = new Set<number>();

  constructor(a: CopyLines, b: CopyLines, start: Pair) {
    this.#a = a;
    this.#b = b;
    this.#start = start;
  }

  add([a, b]: Pair): void {
    this.#aToB.set(a, b);
    this.#matchedB.add(b);
  }

  areInSameBlock([a, b]: Pair): boolean {
    const [startA, startB] = this.#start;
    const isMatchedA = (line: number) => line < startA || this.#aToB.has(line);
    const isMatchedB = (line: number) =>
      line < startB || this.#matchedB.has(line);
    const [parentA, slotA] = blockAround(this.#a, a, isMatchedA);
    const [parentB, slotB] = blockAround(this.#b, b, isMatchedB);
    if (parentA < startA) return parentB < startB;
    return this.#aToB.get(parentA) === parentB && slotA === slotB;
  }
}

function blockAround(
  { parents, slots }: CopyLines,
  line: number,
  isMatched: (line: number) => boolean,
): [parent: number, slot: number] {
  let inner = line;
  while (!isMatched(parents[inner]!)) inner = parents[inner]!;
  return [parents[inner]!, slots[inner]!];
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

  #follow(start: Pair): Pair[] {
    const names = new OneToOneNames();
    const matched = new MatchedLines(this.#a, this.#b, start);
    const pairs: Pair[] = [];
    const ends = this.#endsWithoutOverlap(start);
    let [score, bestScore] = [0, 0];
    let [a, b] = start;
    for (;;) {
      const next = this.#nextPair([a, b], ends, names, matched);
      if (next === undefined) return pairs;
      this.#bindUsedThenDeclared(next, names);
      matched.add(next);
      pairs.push(next);
      score +=
        this.#a.tokens[next[0]]! -
        this.#changedValues(next).length -
        Math.max(
          sumTokens(this.#a, a, next[0]),
          sumTokens(this.#b, b, next[1]),
        );
      bestScore = Math.max(bestScore, score);
      if (score < bestScore - MAX_LOSS) return pairs;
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

  #wholeRuns(pairs: readonly Pair[]): WholeRun[] {
    const runs: WholeRun[] = [];
    const open = new Map<number, { run: WholeRun; score: number }>();
    const gains = this.#gainsUpTo(pairs);
    for (const [at, [a, b]] of pairs.entries()) {
      const lastA = this.#a.lastInside[a]!;
      const lastB = this.#b.lastInside[b]!;
      const longerSide = Math.max(
        sumTokens(this.#a, a, lastA + 1),
        sumTokens(this.#b, b, lastB + 1),
      );
      const matched = gains[this.#endInside(pairs, at)]! - gains[at]!;
      const gain = matched - COST_OF_EXTRA_CODE * longerSide;
      const parents = this.#a.parents[a]! * this.#b.hashes.length;
      const key = parents + this.#b.parents[b]!;
      const before = open.get(key);
      const score = before
        ? before.score - this.#costBetween(pairs, before.run, [a, b])
        : 0;
      if (before && score > 0) {
        before.score = score + gain;
        if (before.score > before.run.score) {
          Object.assign(before.run, { last: at, score: before.score });
        }
      } else if (gain > 0) {
        const run = { from: at, last: at, score: gain };
        runs.push(run);
        open.set(key, { run, score: gain });
      }
    }
    return runs;
  }

  #gainsUpTo(pairs: readonly Pair[]): Float64Array {
    const gains = new Float64Array(pairs.length + 1);
    for (const [at, pair] of pairs.entries()) {
      const changed = this.#changedValues(pair).length;
      const tokens = this.#a.tokens[pair[0]]!;
      const gain = (1 + COST_OF_EXTRA_CODE) * tokens - changed;
      gains[at + 1] = gains[at]! + gain;
    }
    return gains;
  }

  #endInside(pairs: readonly Pair[], at: number): number {
    const last = this.#a.lastInside[pairs[at]![0]]!;
    let [low, high] = [at, pairs.length];
    while (low + 1 < high) {
      const middle = (low + high) >> 1;
      if (pairs[middle]![0] <= last) low = middle;
      else high = middle;
    }
    return high;
  }

  #costBetween(
    pairs: readonly Pair[],
    { from, last }: WholeRun,
    [a, b]: Pair,
  ): number {
    const [endA, endB] = this.#endOf(pairs[last]!);
    const areInOneBlock =
      this.#a.slots[a] === this.#a.slots[pairs[last]![0]] &&
      this.#b.slots[b] === this.#b.slots[pairs[last]![1]];
    const isOverlap =
      this.#a === this.#b && this.#a.lastInside[a]! >= pairs[from]![1];
    if (!areInOneBlock || isOverlap) return Infinity;
    const extra = Math.max(
      sumTokens(this.#a, endA, a),
      sumTokens(this.#b, endB, b),
    );
    return COST_OF_EXTRA_CODE * extra;
  }

  #describe(pairs: readonly Pair[], last: Pair): Copy | undefined {
    const counts = this.#count(pairs);
    const a = rangeOf(this.#a, pairs[0]![0], last[0]);
    const b = rangeOf(this.#b, pairs[0]![1], last[1]);
    const longerSide = Math.max(
      sumTokens(this.#a, a.firstLine, a.lastLine + 1),
      sumTokens(this.#b, b.firstLine, b.lastLine + 1),
    );
    const isPlainData = counts.logic < MIN_LOGIC;
    const { tokens, matched } = isPlainData ? counts.equal : counts.all;
    const similarity = matched / longerSide;
    if (tokens < MIN_COPY_TOKENS || similarity < MIN_SIMILARITY) {
      return undefined;
    }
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

  #count(pairs: readonly Pair[]) {
    const different = new Set<number>();
    const changedNames = new Set<string>();
    const changedValues = new Set<string>();
    const all = { tokens: 0, matched: 0 };
    const equal = { tokens: 0, matched: 0 };
    let [matched, logic] = [0, 0];
    for (const pair of pairs) {
      const line = pair[0];
      const tokens = this.#a.tokens[line]!;
      const names = this.#names(pair, 0, this.#nameCount(line)).filter(
        ([a, b]) => a !== b,
      );
      const values = this.#changedValues(pair);
      for (const [a, b] of names) changedNames.add(`${a} ${b}`);
      for (const [a, b] of values) changedValues.add(`${a} ${b}`);
      const hasOtherValues = values.length > 0;
      const isEqual = !hasOtherValues && names.length === 0;
      const countedOnce = hasOtherValues
        ? this.#a.hashes[line]!
        : this.#a.texts[line]!;
      const newTokens = different.has(countedOnce) ? 0 : tokens;
      if (newTokens > 0) logic += this.#a.logic[line]!;
      different.add(countedOnce);
      matched += tokens;
      all.tokens += newTokens;
      all.matched += tokens - values.length;
      if (!isEqual) continue;
      equal.tokens += newTokens;
      equal.matched += tokens;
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

  #withEqualLinesBetween(pairs: readonly Pair[], end?: Pair): Pair[] {
    const names = new OneToOneNames();
    const matched = new MatchedLines(this.#a, this.#b, pairs[0]!);
    const all: Pair[] = [];
    const add = (pair: Pair): void => {
      this.#bindUsedThenDeclared(pair, names);
      matched.add(pair);
      all.push(pair);
    };
    let [nextA, nextB] = pairs[0]!;
    for (const [at, pair] of [...pairs, ...(end ? [end] : [])].entries()) {
      const isAroundTheSame = (between: Pair): boolean =>
        this.#isAroundTheSame(between, pairs, at);
      this.#addEqualLines([nextA, nextB], pair, isAroundTheSame, (between) => {
        const isUsable =
          this.#usedNamesFit(between, names) && matched.areInSameBlock(between);
        if (isUsable) add(between);
        return isUsable;
      });
      if (pair !== end) add(pair);
      [nextA, nextB] = [pair[0] + 1, pair[1] + 1];
    }
    return all;
  }

  compareFrom(start: Pair): { pairs: readonly Pair[]; copies: Copy[] } {
    const followed = this.#follow(start);
    const pairs = this.#withEqualLinesBetween(
      followed,
      this.#shortlyAfter(followed.at(-1)!),
    );
    const runs = this.#wholeRuns(pairs).toSorted((x, y) => y.score - x.score);
    const copies: Copy[] = [];
    for (const { from, last } of runs) {
      const [firstA, firstB] = pairs[from]!;
      const isPart = copies.some(
        ({ a, b }) => isInside(firstA, a) && isInside(firstB, b),
      );
      const isLongEnough = reachesTokens(
        this.#a,
        firstA,
        this.#endOf(pairs[last]!)[0],
      );
      if (isPart || !isLongEnough) continue;
      const inRun = pairs.slice(from, this.#endInside(pairs, last));
      const end = this.#endOf(pairs[last]!);
      const all = this.#withEqualLinesBetween(inRun, end);
      const copy = this.#describe(all, pairs[last]!);
      if (copy) copies.push(copy);
    }
    return { pairs, copies };
  }

  #shortlyAfter([a, b]: Pair): Pair {
    return [
      Math.min(a + 1 + MAX_SKIPPED_LINES, endOfSurroundingBlock(this.#a, a)),
      Math.min(b + 1 + MAX_SKIPPED_LINES, endOfSurroundingBlock(this.#b, b)),
    ];
  }

  #endOf([a, b]: Pair): Pair {
    return [this.#a.lastInside[a]! + 1, this.#b.lastInside[b]! + 1];
  }

  #addEqualLines(
    from: Pair,
    to: Pair,
    isAroundTheSame: (pair: Pair) => boolean,
    add: (pair: Pair) => boolean,
  ): void {
    const [countA, countB] = [to[0] - from[0], to[1] - from[1]];
    if (countA * countB > MAX_COMPARED_LINES) return;
    const worth = this.#worthOfPairs(from, to, isAroundTheSame);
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

  #worthOfPairs(
    [fromA, fromB]: Pair,
    [toA, toB]: Pair,
    isAroundTheSame: (pair: Pair) => boolean,
  ): Float64Array | undefined {
    let worth: Float64Array | undefined;
    const countB = toB - fromB;
    for (let a = fromA; a < toA; a++) {
      for (let b = fromB; b < toB; b++) {
        const isEqual =
          this.#a.hashes[a] === this.#b.hashes[b] ||
          (this.#a.texts[a] === this.#b.texts[b] &&
            this.#a.tokens[a] === this.#b.tokens[b]);
        if (!isEqual || !isAroundTheSame([a, b])) continue;
        worth ??= new Float64Array((toA - fromA) * countB);
        const changed = this.#changedValues([a, b]).length;
        worth[(a - fromA) * countB + b - fromB] =
          this.#a.tokens[a]! + 1 - changed / 1000;
      }
    }
    return worth;
  }

  #isAroundTheSame(
    [a, b]: Pair,
    pairs: readonly Pair[],
    from: number,
  ): boolean {
    for (let at = from; at < pairs.length; at++) {
      const [laterA, laterB] = pairs[at]!;
      const slotA = slotTowards(this.#a, a, laterA);
      const slotB = slotTowards(this.#b, b, laterB);
      if (slotA !== slotB) return false;
      if (slotA === undefined) return true;
    }
    return true;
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
    matched: MatchedLines,
  ): Pair | undefined {
    for (const [skippedA, skippedB] of FEWEST_SKIPS_FIRST) {
      const a = fromA + skippedA;
      const b = fromB + skippedB;
      if (a >= endA || b >= endB) continue;
      if (!this.#isSame(a, b, skippedA + skippedB > 0)) continue;
      if (!this.#usedNamesFit([a, b], names)) continue;
      if (matched.areInSameBlock([a, b])) return [a, b];
    }
    return undefined;
  }

  #previousPair([fromA, fromB]: Pair): Pair | undefined {
    const parents: Pair = [this.#a.parents[fromA]!, this.#b.parents[fromB]!];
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
    const [a, b] = parents;
    const areSmallAndEqual = a >= 0 && b >= 0 && this.#isSame(a, b, false);
    return areSmallAndEqual ? parents : undefined;
  }

  #isSame(a: number, b: number, isAfterSkip: boolean): boolean {
    return (
      this.#a.hashes[a] === this.#b.hashes[b] &&
      (!isAfterSkip || this.#a.tokens[a]! >= MIN_TOKENS_AFTER_SKIP)
    );
  }

  #names([a, b]: Pair, from: number, to: number): Pair[] {
    if (this.#a.hashes[a] !== this.#b.hashes[b]) return NOTHING;
    if (from === to) return NOTHING;
    const startA = this.#a.nameOffsets[a]!;
    const startB = this.#b.nameOffsets[b]!;
    const names: Pair[] = [];
    for (let at = from; at < to; at++) {
      names.push([this.#a.names[startA + at]!, this.#b.names[startB + at]!]);
    }
    return names;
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

  #changedValues([a, b]: Pair): Pair[] {
    if (this.#a.hashes[a] !== this.#b.hashes[b]) return NOTHING;
    if (this.#a.texts[a] === this.#b.texts[b]) return NOTHING;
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

export const hasOtherContent = ({ changedContent }: Copy): boolean =>
  changedContent >= OTHER_CONTENT_FROM;

const isInside = (line: number, side: CopySide): boolean =>
  line >= side.firstLine && line <= side.lastLine;

const isWithin = (inner: CopySide, outer: CopySide): boolean =>
  isInside(inner.firstLine, outer) && isInside(inner.lastLine, outer);

const contains = (outer: Copy, inner: Copy): boolean =>
  isWithin(inner.a, outer.a) && isWithin(inner.b, outer.b);

export function copiesBetween(
  a: CopyLines,
  b: CopyLines,
  starts: readonly Pair[],
): Copy[] {
  const comparison = new Comparison(a, b);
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
    for (const pair of compared) followed.add(comparison.key(pair));
    return isFound;
  };
  const isDone = (start: Pair): boolean =>
    followed.has(comparison.key(start)) ||
    copies.some(
      (copy) => isInside(start[0], copy.a) && isInside(start[1], copy.b),
    );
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
