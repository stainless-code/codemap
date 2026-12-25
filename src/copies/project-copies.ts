import type { Copy } from "./compare";
import type { CopyLines } from "./copy-lines";
import { COMMON_FROM, copiesOf, possibleStarts } from "./find-copies";
import type { CopyIndex, FileCopy } from "./find-copies";
import { connectedParts, groupConnected } from "./group-copies";
import type { CopyGroup } from "./group-copies";

export interface ChangeableCopyIndex extends CopyIndex {
  countPlaces(keys: readonly number[]): Map<number, number>;
  filesWith(key: number): string[];
}

interface Part {
  copies: FileCopy[];
  groups: CopyGroup[];
}

function countKeys(lines: CopyLines | undefined): Map<number, number> {
  const counts = new Map<number, number>();
  for (const { key } of lines ? possibleStarts(lines) : []) {
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function filesToCompareAgain(
  index: ChangeableCopyIndex,
  before: CopyLines | undefined,
  after: CopyLines | undefined,
): Map<string, Set<string>> {
  const [countsBefore, countsAfter] = [countKeys(before), countKeys(after)];
  const changed = [...new Set([...countsBefore.keys(), ...countsAfter.keys()])]
    .map((key) => ({
      key,
      added: (countsAfter.get(key) ?? 0) - (countsBefore.get(key) ?? 0),
    }))
    .filter(({ added }) => added !== 0);
  const counts = index.countPlaces(changed.map(({ key }) => key));
  const again = new Map<string, Set<string>>();
  for (const { key, added } of changed) {
    const now = counts.get(key) ?? 0;
    if (now > COMMON_FROM === now - added > COMMON_FROM) continue;
    const files = index.filesWith(key);
    for (const file of files) {
      again.set(file, new Set([...(again.get(file) ?? []), ...files]));
    }
  }
  return again;
}

const isBetween = (copy: FileCopy, file: string, others: Set<string>) =>
  (copy.fileA === file && others.has(copy.fileB)) ||
  (copy.fileB === file && others.has(copy.fileA));

export class CopiesOfProject {
  readonly #index: ChangeableCopyIndex;
  readonly #isWanted: (copy: Copy) => boolean;
  readonly #copiesOfFile = new Map<string, Set<FileCopy>>();
  readonly #partOf = new Map<FileCopy, Part>();

  constructor(
    index: ChangeableCopyIndex,
    copies: readonly FileCopy[],
    isWanted: (copy: Copy) => boolean = () => true,
  ) {
    this.#index = index;
    this.#isWanted = isWanted;
    this.#add(copies.filter(isWanted));
  }

  groups(): CopyGroup[] {
    return [...new Set(this.#partOf.values())].flatMap(({ groups }) => groups);
  }

  update(file: string, before?: CopyLines, after?: CopyLines): void {
    const again = filesToCompareAgain(this.#index, before, after);
    const removed = new Set(this.#copiesOfFile.get(file));
    const added = after ? copiesOf(file, this.#index) : [];
    again.delete(file);
    for (const [other, others] of again) {
      for (const copy of this.#copiesOfFile.get(other) ?? []) {
        if (isBetween(copy, other, others)) removed.add(copy);
      }
      const isWanted = (another: string) =>
        another !== file && another >= other && others.has(another);
      added.push(...copiesOf(other, this.#index, isWanted));
    }
    this.#replace(removed, added.filter(this.#isWanted));
  }

  #replace(removed: ReadonlySet<FileCopy>, added: readonly FileCopy[]): void {
    const parts = new Set<Part>();
    for (const copy of removed) parts.add(this.#partOf.get(copy)!);
    for (const copy of removed) this.#forget(copy);
    for (const copy of added) {
      for (const known of this.#touching(copy)) {
        parts.add(this.#partOf.get(known)!);
      }
    }
    const kept = [...parts].flatMap(({ copies }) =>
      copies.filter((copy) => !removed.has(copy)),
    );
    this.#add([...kept, ...added]);
  }

  #forget(copy: FileCopy): void {
    this.#partOf.delete(copy);
    for (const file of [copy.fileA, copy.fileB]) {
      this.#copiesOfFile.get(file)?.delete(copy);
    }
  }

  *#touching(copy: FileCopy): Generator<FileCopy> {
    const sides = [
      { file: copy.fileA, ...copy.a },
      { file: copy.fileB, ...copy.b },
    ];
    for (const { file, firstLine, lastLine } of sides) {
      for (const known of this.#copiesOfFile.get(file) ?? []) {
        const isTouching = [
          known.fileA === file && known.a,
          known.fileB === file && known.b,
        ].some(
          (side) =>
            side && side.firstLine <= lastLine && side.lastLine >= firstLine,
        );
        if (isTouching) yield known;
      }
    }
  }

  #add(copies: readonly FileCopy[]): void {
    const linesOf = (file: string) => this.#index.lines(file);
    for (const connected of connectedParts(copies)) {
      const groups = groupConnected(connected, linesOf, this.#isWanted);
      const part = { copies: connected, groups };
      for (const copy of connected) {
        this.#partOf.set(copy, part);
        for (const file of [copy.fileA, copy.fileB]) {
          const known = this.#copiesOfFile.get(file) ?? new Set();
          this.#copiesOfFile.set(file, known.add(copy));
        }
      }
    }
  }
}
