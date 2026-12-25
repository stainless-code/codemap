import type { CopyLines } from "./copy-lines";
import { MatchedLines } from "./line-pairs";
import type { LinePairs, Pair } from "./line-pairs";

const MAX_COMPARED_LINES = 1_000_000;
const MAX_WORK = 1_000_000;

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
  a: number,
  b: number,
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

interface Match {
  a: number;
  b: number;
  worth: number;
}

function matchesBetween(
  lines: LinePairs,
  [fromA, fromB]: Pair,
  [toA, toB]: Pair,
  isAllowed: (a: number, b: number) => boolean,
): Match[] {
  const matches: Match[] = [];
  const { hashes, texts, tokens } = lines.b;
  for (let a = fromA; a < toA; a++) {
    const hash = lines.a.hashes[a]!;
    const text = lines.a.texts[a]!;
    const size = lines.a.tokens[a]!;
    for (let b = fromB; b < toB; b++) {
      const isEqual =
        hashes[b] === hash || (texts[b] === text && tokens[b] === size);
      if (!isEqual || !isAllowed(a, b)) continue;
      const changed = lines.countChangedValues(a, b);
      matches.push({ a, b, worth: size + 1 - changed / 1000 });
    }
  }
  return matches;
}

interface Position {
  row: number;
  column: number;
  isAtColumn: boolean;
}

class BestPath {
  readonly #linesA: number[];
  readonly #linesB: number[];
  readonly #width: number;
  readonly #worth: Float64Array;
  readonly #best: Float64Array;
  #work = 0;

  constructor(matches: readonly Match[]) {
    this.#linesA = [...new Set(matches.map(({ a }) => a))];
    this.#linesB = [...new Set(matches.map(({ b }) => b))].toSorted(
      (x, y) => x - y,
    );
    this.#width = this.#linesB.length + 1;
    const size = (this.#linesA.length + 1) * this.#width;
    this.#worth = new Float64Array(size);
    this.#best = new Float64Array(size);
    const columns = new Map(this.#linesB.map((line, column) => [line, column]));
    let row = 0;
    for (const { a, b, worth } of matches) {
      if (this.#linesA[row] !== a) row++;
      this.#worth[row * this.#width + columns.get(b)!] = worth;
    }
  }

  addTo(fromB: number, add: (pair: Pair) => boolean): void {
    const [best, worth, width] = [this.#best, this.#worth, this.#width];
    const [linesA, linesB] = [this.#linesA, this.#linesB];
    let begin = { row: 0, column: 0, isAtColumn: linesB[0] === fromB };
    let { row, column, isAtColumn } = begin;
    this.#update(begin, linesA.length - 1, linesB.length - 1);
    while (row < linesA.length && column < linesB.length) {
      const at = row * width + column;
      const own = isAtColumn ? worth[at]! : 0;
      if (own > 0 && best[at] === best[at + width + 1]! + own) {
        if (add([linesA[row]!, linesB[column]!])) {
          begin = {
            row: row + 1,
            column: column + 1,
            isAtColumn: linesB[column + 1] === linesB[column]! + 1,
          };
        } else {
          worth[at] = 0;
          if (this.#work > MAX_WORK) {
            this.#addFirstUsable(begin, add);
            return;
          }
          this.#update(begin, row, column);
        }
        ({ row, column, isAtColumn } = begin);
      } else if (best[at] === best[at + width]) row++;
      else {
        if (isAtColumn) column++;
        isAtColumn = true;
      }
    }
  }

  #addFirstUsable(begin: Position, add: (pair: Pair) => boolean): void {
    let nextColumn = begin.column;
    for (let row = begin.row; row < this.#linesA.length; row++) {
      for (let column = nextColumn; column < this.#linesB.length; column++) {
        if (this.#worth[row * this.#width + column] === 0) continue;
        if (!add([this.#linesA[row]!, this.#linesB[column]!])) continue;
        nextColumn = column + 1;
        break;
      }
    }
  }

  #update(begin: Position, lastRow: number, lastColumn: number): void {
    const [best, worth, width] = [this.#best, this.#worth, this.#width];
    this.#work += (lastRow - begin.row + 1) * (lastColumn - begin.column + 1);
    for (let row = lastRow; row >= begin.row; row--) {
      for (let column = lastColumn; column >= begin.column; column--) {
        const at = row * width + column;
        best[at] = Math.max(
          best[at + width]!,
          best[at + 1]!,
          best[at + width + 1]! + worth[at]!,
        );
      }
    }
  }
}

function addEqualLines(
  lines: LinePairs,
  from: Pair,
  end: Pair,
  isAllowed: (a: number, b: number) => boolean,
  add: (pair: Pair) => boolean,
): void {
  if ((end[0] - from[0]) * (end[1] - from[1]) > MAX_COMPARED_LINES) return;
  const matches = matchesBetween(lines, from, end, isAllowed);
  if (matches.length > 0) new BestPath(matches).addTo(from[1], add);
}

export function withEqualLinesBetween(
  lines: LinePairs,
  pairs: readonly Pair[],
  end: Pair,
): Pair[] {
  const all: Pair[] = [];
  let matched: MatchedLines | undefined;
  const add = (pair: Pair): void => {
    matched?.add(pair);
    all.push(pair);
  };
  const addIfUsable = (pair: Pair): boolean => {
    if (matched === undefined) {
      matched = new MatchedLines(lines, pairs[0]!, { canMoveInList: true });
      for (const known of all) matched.add(known);
    }
    const isUsable = matched.fits(...pair);
    if (isUsable) add(pair);
    return isUsable;
  };
  let next = pairs[0]!;
  for (let at = 0; at <= pairs.length; at++) {
    const pair = pairs[at] ?? end;
    if (next[0] < pair[0] && next[1] < pair[1]) {
      const isAllowed = (a: number, b: number): boolean =>
        !(lines.isSameFile && a >= b) &&
        areAroundTheSame(lines, a, b, pairs, at);
      addEqualLines(lines, next, pair, isAllowed, addIfUsable);
    }
    if (at < pairs.length) add(pair);
    next = [pair[0] + 1, pair[1] + 1];
  }
  return all;
}
