import { isInList } from "./copy-lines";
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

  key(a: number, b: number): number {
    return a * this.b.hashes.length + b;
  }

  areEqual(a: number, b: number): boolean {
    return this.a.hashes[a] === this.b.hashes[b];
  }

  haveSameText(a: number, b: number): boolean {
    return (
      this.a.texts[a] === this.b.texts[b] &&
      this.a.tokens[a] === this.b.tokens[b]
    );
  }

  changedNames([a, b]: Pair): Pair[] {
    if (!this.areEqual(a, b) || this.haveSameText(a, b)) return NOTHING;
    const [from, to] = [this.a.nameOffsets[a]!, this.a.nameOffsets[a + 1]!];
    const toB = this.b.nameOffsets[b]! - from;
    return changesIn(this.a.names, this.b.names, from, to, toB);
  }

  changedValues([a, b]: Pair): Pair[] {
    if (!this.areEqual(a, b) || this.haveSameText(a, b)) return NOTHING;
    const [from, to] = [this.a.valueOffsets[a]!, this.a.valueOffsets[a + 1]!];
    const toB = this.b.valueOffsets[b]! - from;
    return changesIn(this.a.values, this.b.values, from, to, toB);
  }

  countChangedValues(a: number, b: number): number {
    if (!this.areEqual(a, b) || this.haveSameText(a, b)) return 0;
    const [from, to] = [this.a.valueOffsets[a]!, this.a.valueOffsets[a + 1]!];
    const toB = this.b.valueOffsets[b]! - from;
    let count = 0;
    for (let at = from; at < to; at++) {
      if (this.a.values[at] !== this.b.values[at + toB]) count++;
    }
    return count;
  }
}

function changesIn(
  inA: Uint32Array,
  inB: Uint32Array,
  from: number,
  to: number,
  toB: number,
): Pair[] {
  let changes = NOTHING;
  for (let at = from; at < to; at++) {
    const [a, b] = [inA[at]!, inB[at + toB]!];
    if (a === b) continue;
    if (changes === NOTHING) changes = [];
    changes.push([a, b]);
  }
  return changes;
}

function placeInList(
  { parents, slots, lastInside }: CopyLines,
  line: number,
): number {
  let place = 0;
  for (let at = parents[line]! + 1; at < line; at = lastInside[at]! + 1) {
    if (slots[at] === slots[line]) place++;
  }
  return place;
}

export class MatchedLines {
  readonly #lines: LinePairs;
  readonly #canMoveInList: boolean;
  readonly #startA: number;
  readonly #startB: number;
  readonly #parentsAToB = new Map<number, number>();
  readonly #parentsInB = new Set<number>();
  readonly #nameToB = new Map<number, number>();
  readonly #nameToA = new Map<number, number>();

  constructor(
    lines: LinePairs,
    [startA, startB]: Pair,
    { canMoveInList }: { canMoveInList: boolean },
  ) {
    this.#lines = lines;
    this.#canMoveInList = canMoveInList;
    this.#startA = startA;
    this.#startB = startB;
  }

  add([a, b]: Pair): void {
    const { a: linesA, b: linesB } = this.#lines;
    if (linesA.lastInside[a]! > a) this.#parentsAToB.set(a, b);
    if (linesB.lastInside[b]! > b) this.#parentsInB.add(b);
    if (!this.#lines.areEqual(a, b)) return;
    const [from, to] = [linesA.nameOffsets[a]!, linesA.nameOffsets[a + 1]!];
    const toB = linesB.nameOffsets[b]! - from;
    const firstUsed = from + linesA.declaredCounts[a]!;
    for (let at = firstUsed; at < to; at++) {
      this.#bind(linesA.names[at]!, linesB.names[at + toB]!);
    }
    for (let at = from; at < firstUsed; at++) {
      this.#bind(linesA.names[at]!, linesB.names[at + toB]!);
    }
  }

  fits(a: number, b: number): boolean {
    return this.#doUsedNamesFit(a, b) && this.#areInSameBlock(a, b);
  }

  #doUsedNamesFit(a: number, b: number): boolean {
    if (!this.#lines.areEqual(a, b)) return true;
    const { a: linesA, b: linesB } = this.#lines;
    const [from, to] = [linesA.nameOffsets[a]!, linesA.nameOffsets[a + 1]!];
    const toB = linesB.nameOffsets[b]! - from;
    for (let at = from + linesA.declaredCounts[a]!; at < to; at++) {
      const [nameA, nameB] = [linesA.names[at]!, linesB.names[at + toB]!];
      if ((this.#nameToB.get(nameA) ?? nameB) !== nameB) return false;
      if ((this.#nameToA.get(nameB) ?? nameA) !== nameA) return false;
    }
    return true;
  }

  #bind(a: number, b: number): void {
    const previousB = this.#nameToB.get(a);
    if (previousB === b) return;
    if (previousB !== undefined) this.#nameToA.delete(previousB);
    const previousA = this.#nameToA.get(b);
    if (previousA !== undefined) this.#nameToB.delete(previousA);
    this.#nameToB.set(a, b);
    this.#nameToA.set(b, a);
  }

  #areInSameBlock(a: number, b: number): boolean {
    const { a: linesA, b: linesB } = this.#lines;
    const [startA, startB] = [this.#startA, this.#startB];
    let [innerA, innerB] = [a, b];
    let parentA = linesA.parents[a]!;
    while (parentA >= startA && !this.#parentsAToB.has(parentA)) {
      innerA = parentA;
      parentA = linesA.parents[parentA]!;
    }
    let parentB = linesB.parents[b]!;
    while (parentB >= startB && !this.#parentsInB.has(parentB)) {
      innerB = parentB;
      parentB = linesB.parents[parentB]!;
    }
    if (parentA < startA) return parentB < startB;
    const isSameSlot =
      this.#parentsAToB.get(parentA) === parentB &&
      linesA.slots[innerA] === linesB.slots[innerB];
    if (!isSameSlot || this.#canMoveInList) return isSameSlot;
    return (
      !isInList(linesA.slots[innerA]!) ||
      placeInList(linesA, innerA) === placeInList(linesB, innerB)
    );
  }
}
