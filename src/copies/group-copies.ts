import { asCopyOfWhole, copiesOfWhole } from "./compare";
import type { Copy, CopySide } from "./compare";
import { sliceLines, sumTokens } from "./copy-lines";
import type { CopyLines } from "./copy-lines";
import type { FileCopy } from "./find-copies";
import type { Pair } from "./line-pairs";

const MIN_COVERED = 0.7;

export interface PlaceInFile extends CopySide {
  file: string;
}

export interface PlaceOfGroup extends PlaceInFile {
  copy: Copy;
}

export interface CopyGroup {
  reference: PlaceInFile;
  places: PlaceOfGroup[];
}

interface Link {
  pieces: [PlaceInFile, PlaceInFile];
  copies: [seenFromA: Copy, seenFromB: Copy];
  isCovered: boolean;
}

type LinesOf = (file: string) => CopyLines;

const overlaps = (x: CopySide, y: CopySide): boolean =>
  x.firstLine <= y.lastLine && y.firstLine <= x.lastLine;

const byPlace = (x: PlaceInFile, y: PlaceInFile): number =>
  x.file === y.file
    ? x.firstLine - y.firstLine || x.lastLine - y.lastLine
    : x.file < y.file
      ? -1
      : 1;

const seenFromB = (copy: Copy): Copy => ({
  ...copy,
  a: copy.b,
  b: copy.a,
  pairs: copy.pairs.map(([a, b]): Pair => [b, a]),
});

function placeOf(
  file: string,
  copy: Copy,
  reference: PlaceInFile,
): PlaceOfGroup {
  const { firstLine } = reference;
  const pairs = copy.pairs.map(([a, b]): Pair => [a + firstLine, b]);
  return { file, ...copy.b, copy: { ...copy, a: reference, pairs } };
}

class Grouping {
  readonly #linesOf: LinesOf;
  readonly #isWanted: (copy: Copy) => boolean;
  readonly #links: Link[];
  readonly #linksOfFile = new Map<string, Link[]>();

  constructor(
    copies: readonly FileCopy[],
    linesOf: LinesOf,
    isWanted: (copy: Copy) => boolean,
  ) {
    this.#linesOf = linesOf;
    this.#isWanted = isWanted;
    this.#links = copies.map((copy) => ({
      pieces: [
        { file: copy.fileA, ...copy.a },
        { file: copy.fileB, ...copy.b },
      ],
      copies: [copy, seenFromB(copy)],
      isCovered: false,
    }));
    for (const link of this.#links) {
      for (const file of new Set(link.pieces.map((piece) => piece.file))) {
        const links = this.#linksOfFile.get(file) ?? [];
        this.#linksOfFile.set(file, links);
        links.push(link);
      }
    }
  }

  groups(): CopyGroup[] {
    const groups: CopyGroup[] = [];
    const largestFirst = this.#links
      .flatMap((link) => link.pieces.map((piece) => ({ piece, link })))
      .toSorted(
        (x, y) => y.piece.size - x.piece.size || byPlace(x.piece, y.piece),
      );
    for (const { piece, link } of largestFirst) {
      if (link.isCovered) continue;
      const group = this.#groupAround(piece);
      if (group.places.length === 0) continue;
      groups.push(group);
      this.#markCovered(group);
    }
    return groups;
  }

  #groupAround(reference: PlaceInFile): CopyGroup {
    const { file, firstLine, lastLine } = reference;
    const places: PlaceOfGroup[] = [];
    const startsByFile = new Map<string, Pair[]>();
    let slice: CopyLines | undefined;
    const whole = (): CopyLines =>
      (slice ??= sliceLines(this.#linesOf(file), firstLine, lastLine + 1));
    const add = (other: string, copy: Copy | undefined): void => {
      if (!copy || !this.#isWanted(copy)) return;
      places.push(placeOf(other, copy, reference));
    };
    for (const [own, other, copy] of this.#linksAt(reference)) {
      const pairs = copy.pairs
        .filter(([line]) => line >= firstLine && line <= lastLine)
        .map(([line, otherLine]): Pair => [line - firstLine, otherLine]);
      if (own.firstLine === firstLine && own.lastLine === lastLine) {
        places.push({ file: other.file, ...copy.b, copy });
      } else if (pairs.length === copy.pairs.length) {
        const lines = this.#linesOf(other.file);
        add(other.file, asCopyOfWhole(whole(), lines, { ...copy, pairs }));
      } else {
        const starts = startsByFile.get(other.file) ?? [];
        startsByFile.set(other.file, [...starts, ...pairs]);
      }
    }
    for (const [other, starts] of startsByFile) {
      const copies = copiesOfWhole(whole(), this.#linesOf(other), starts);
      for (const copy of copies) add(other, copy);
    }
    const kept = this.#withoutOverlap(places, reference);
    return { reference, places: kept.toSorted(byPlace) };
  }

  *#linksAt(
    reference: PlaceInFile,
  ): Generator<[own: PlaceInFile, other: PlaceInFile, copy: Copy]> {
    for (const { pieces, copies } of this.#linksOfFile.get(reference.file)!) {
      const [a, b] = pieces;
      const isAt = (piece: PlaceInFile) =>
        piece.file === reference.file && overlaps(piece, reference);
      if (isAt(a)) yield [a, b, copies[0]];
      if (isAt(b)) yield [b, a, copies[1]];
    }
  }

  #withoutOverlap(
    places: readonly PlaceOfGroup[],
    reference: PlaceInFile,
  ): PlaceOfGroup[] {
    const kept = new Map<string, PlaceOfGroup[]>();
    const bestFirst = places.toSorted(
      (x, y) => y.copy.similarity - x.copy.similarity || byPlace(x, y),
    );
    for (const place of bestFirst) {
      const inFile = kept.get(place.file) ?? [];
      const isFree =
        !inFile.some((other) => overlaps(place, other)) &&
        !(place.file === reference.file && overlaps(place, reference));
      if (isFree) kept.set(place.file, [...inFile, place]);
    }
    return [...kept.values()].flat();
  }

  #markCovered({ reference, places }: CopyGroup): void {
    const inFile = Map.groupBy([reference, ...places], ({ file }) => file);
    for (const file of inFile.keys()) {
      for (const link of this.#linksOfFile.get(file)!) {
        if (link.isCovered) continue;
        const [x, y] = link.pieces.map((piece) =>
          (inFile.get(piece.file) ?? []).find((place) =>
            this.#isMostlyIn(piece, place),
          ),
        );
        link.isCovered = x !== undefined && y !== undefined && x !== y;
      }
    }
  }

  #isMostlyIn(piece: PlaceInFile, place: PlaceInFile): boolean {
    if (!overlaps(piece, place)) return false;
    const isInside =
      piece.firstLine >= place.firstLine && piece.lastLine <= place.lastLine;
    if (isInside) return true;
    const inside = sumTokens(
      this.#linesOf(piece.file),
      Math.max(piece.firstLine, place.firstLine),
      Math.min(piece.lastLine, place.lastLine) + 1,
    );
    return inside >= MIN_COVERED * piece.size;
  }
}

export function groupConnected(
  copies: readonly FileCopy[],
  linesOf: LinesOf,
  isWanted: (copy: Copy) => boolean,
): CopyGroup[] {
  return new Grouping(copies, linesOf, isWanted).groups();
}

export function connectedParts(copies: readonly FileCopy[]): FileCopy[][] {
  const partOf = new Map(copies.map((copy) => [copy, [copy]]));
  const join = (x: FileCopy, y: FileCopy): void => {
    const [small, large] = [partOf.get(x)!, partOf.get(y)!].toSorted(
      (one, other) => one.length - other.length,
    );
    if (small === large) return;
    for (const copy of small!) partOf.set(copy, large!);
    large!.push(...small!);
  };
  const sides = copies.flatMap((copy) => [
    { file: copy.fileA, ...copy.a, copy },
    { file: copy.fileB, ...copy.b, copy },
  ]);
  let last: (typeof sides)[number] | undefined;
  for (const side of sides.toSorted(byPlace)) {
    const isNext = last?.file !== side.file || last.lastLine < side.firstLine;
    if (!isNext) join(last!.copy, side.copy);
    if (isNext || side.lastLine > last!.lastLine) last = side;
  }
  return [...new Set(partOf.values())];
}

export function groupCopies(
  copies: readonly FileCopy[],
  linesOf: LinesOf,
  isWanted: (copy: Copy) => boolean = () => true,
): CopyGroup[] {
  return connectedParts(copies.filter(isWanted)).flatMap((part) =>
    groupConnected(part, linesOf, isWanted),
  );
}
