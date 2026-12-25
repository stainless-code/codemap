import { isInList, sumTokens } from "./copy-lines";
import type { LinePairs, Pair } from "./line-pairs";

const COST_OF_EXTRA_CODE = 0.5;

export interface WholeRun {
  pairs: Pair[];
  last: Pair;
}

interface OpenRun {
  from: number;
  last: number;
  score: number;
  scoreNow: number;
}

export const endOf = ({ a, b }: LinePairs, [lineA, lineB]: Pair): Pair => [
  a.lastInside[lineA]! + 1,
  b.lastInside[lineB]! + 1,
];

function gainsUpTo(lines: LinePairs, pairs: readonly Pair[]): Float64Array {
  const gains = new Float64Array(pairs.length + 1);
  for (const [at, pair] of pairs.entries()) {
    const changed = lines.countChangedValues(...pair);
    const gain = (1 + COST_OF_EXTRA_CODE) * lines.a.tokens[pair[0]]! - changed;
    gains[at + 1] = gains[at]! + gain;
  }
  return gains;
}

function endInside(
  { a: { lastInside } }: LinePairs,
  pairs: readonly Pair[],
  at: number,
): number {
  const last = lastInside[pairs[at]![0]]!;
  let [low, high] = [at, pairs.length];
  while (low + 1 < high) {
    const middle = (low + high) >> 1;
    if (pairs[middle]![0] <= last) low = middle;
    else high = middle;
  }
  return high;
}

const costOf = (lines: LinePairs, from: Pair, to: Pair): number =>
  COST_OF_EXTRA_CODE *
  Math.max(
    sumTokens(lines.a, from[0], to[0]),
    sumTokens(lines.b, from[1], to[1]),
  );

const doOverlap = (
  { a, isSameFile }: LinePairs,
  first: Pair,
  last: Pair,
): boolean => isSameFile && a.lastInside[last[0]]! >= first[1];

function canContinue(
  lines: LinePairs,
  first: Pair,
  last: Pair,
  next: Pair,
): boolean {
  const { a, b } = lines;
  return (
    !doOverlap(lines, first, next) &&
    !isInList(a.slots[next[0]]!) &&
    a.slots[next[0]] === a.slots[last[0]] &&
    b.slots[next[1]] === b.slots[last[1]]
  );
}

export function wholeRuns(
  lines: LinePairs,
  pairs: readonly Pair[],
): WholeRun[] {
  const runs: OpenRun[] = [];
  const openRuns = new Map<number, OpenRun>();
  const gains = gainsUpTo(lines, pairs);
  for (const [at, pair] of pairs.entries()) {
    const matched = gains[endInside(lines, pairs, at)]! - gains[at]!;
    const gain = matched - costOf(lines, pair, endOf(lines, pair));
    const block = lines.key(
      lines.a.parents[pair[0]]!,
      lines.b.parents[pair[1]]!,
    );
    const run = openRuns.get(block);
    const last = run && pairs[run.last]!;
    const score =
      run && canContinue(lines, pairs[run.from]!, last!, pair)
        ? run.scoreNow - costOf(lines, endOf(lines, last!), pair)
        : 0;
    if (run && score > 0) {
      run.scoreNow = score + gain;
      if (run.scoreNow > run.score) {
        run.score = run.scoreNow;
        run.last = at;
      }
    } else if (gain > 0 && !doOverlap(lines, pair, pair)) {
      const started = { from: at, last: at, score: gain, scoreNow: gain };
      runs.push(started);
      openRuns.set(block, started);
    }
  }
  return runs
    .toSorted((x, y) => y.score - x.score)
    .map(({ from, last }) => ({
      pairs: pairs.slice(from, endInside(lines, pairs, last)),
      last: pairs[last]!,
    }));
}
