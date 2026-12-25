import type { CopyLines } from "./copy-lines";

export type Pair = readonly [a: number, b: number];

const NOTHING: Pair[] = [];

export class LinePairs {
  readonly a: CopyLines;
  readonly b: CopyLines;

  constructor(a: CopyLines, b: CopyLines) {
    this.a = a;
    this.b = b;
  }

  get isSameFile(): boolean {
    return this.a === this.b;
  }

  key([a, b]: Pair): number {
    return a * this.b.hashes.length + b;
  }

  parentsOf([a, b]: Pair): Pair {
    return [this.a.parents[a]!, this.b.parents[b]!];
  }

  endOf([a, b]: Pair): Pair {
    return [this.a.lastInside[a]! + 1, this.b.lastInside[b]! + 1];
  }

  areEqual([a, b]: Pair): boolean {
    return this.a.hashes[a] === this.b.hashes[b];
  }

  haveSameText([a, b]: Pair): boolean {
    return (
      this.a.texts[a] === this.b.texts[b] &&
      this.a.tokens[a] === this.b.tokens[b]
    );
  }

  usedNames(pair: Pair): Pair[] {
    const declared = this.a.declaredCounts[pair[0]]!;
    return this.#names(pair, declared, this.#nameCount(pair));
  }

  declaredNames(pair: Pair): Pair[] {
    return this.#names(pair, 0, this.a.declaredCounts[pair[0]]!);
  }

  changedNames(pair: Pair): Pair[] {
    if (this.haveSameText(pair)) return NOTHING;
    return this.#names(pair, 0, this.#nameCount(pair)).filter(
      ([a, b]) => a !== b,
    );
  }

  changedValues(pair: Pair): Pair[] {
    if (!this.areEqual(pair) || this.haveSameText(pair)) return NOTHING;
    const [a, b] = pair;
    const startA = this.a.valueOffsets[a]!;
    const startB = this.b.valueOffsets[b]!;
    const count = this.a.valueOffsets[a + 1]! - startA;
    const changed: Pair[] = [];
    for (let at = 0; at < count; at++) {
      const valueA = this.a.values[startA + at]!;
      const valueB = this.b.values[startB + at]!;
      if (valueA !== valueB) changed.push([valueA, valueB]);
    }
    return changed;
  }

  #nameCount([a]: Pair): number {
    return this.a.nameOffsets[a + 1]! - this.a.nameOffsets[a]!;
  }

  #names(pair: Pair, from: number, to: number): Pair[] {
    if (from === to || !this.areEqual(pair)) return NOTHING;
    const startA = this.a.nameOffsets[pair[0]]!;
    const startB = this.b.nameOffsets[pair[1]]!;
    const names: Pair[] = [];
    for (let at = from; at < to; at++) {
      names.push([this.a.names[startA + at]!, this.b.names[startB + at]!]);
    }
    return names;
  }
}

export class MatchedLines {
  readonly #lines: LinePairs;
  readonly #start: Pair;
  readonly #aToB = new Map<number, number>();
  readonly #matchedB = new Set<number>();
  readonly #nameToB = new Map<number, number>();
  readonly #nameToA = new Map<number, number>();

  constructor(lines: LinePairs, start: Pair) {
    this.#lines = lines;
    this.#start = start;
  }

  add(pair: Pair): void {
    this.#aToB.set(...pair);
    this.#matchedB.add(pair[1]);
    for (const names of this.#lines.usedNames(pair)) this.#bind(names);
    for (const names of this.#lines.declaredNames(pair)) this.#bind(names);
  }

  fits(pair: Pair): boolean {
    const doNamesFit = this.#lines
      .usedNames(pair)
      .every(
        ([a, b]) =>
          (this.#nameToB.get(a) ?? b) === b &&
          (this.#nameToA.get(b) ?? a) === a,
      );
    return doNamesFit && this.#areInSameBlock(pair);
  }

  #bind([a, b]: Pair): void {
    const previousB = this.#nameToB.get(a);
    if (previousB !== undefined) this.#nameToA.delete(previousB);
    const previousA = this.#nameToA.get(b);
    if (previousA !== undefined) this.#nameToB.delete(previousA);
    this.#nameToB.set(a, b);
    this.#nameToA.set(b, a);
  }

  #areInSameBlock([a, b]: Pair): boolean {
    const [startA, startB] = this.#start;
    const isMatchedA = (line: number) => line < startA || this.#aToB.has(line);
    const isMatchedB = (line: number) =>
      line < startB || this.#matchedB.has(line);
    const [parentA, slotA] = blockAround(this.#lines.a, a, isMatchedA);
    const [parentB, slotB] = blockAround(this.#lines.b, b, isMatchedB);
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
