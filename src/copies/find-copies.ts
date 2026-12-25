import { copiesBetween } from "./compare";
import type { Copy } from "./compare";
import type { CopyLines } from "./copy-lines";
import { Hasher } from "./hasher";
import type { Pair } from "./line-pairs";

export interface FileCopy extends Copy {
  fileA: string;
  fileB: string;
}

export interface Start {
  key: number;
  line: number;
}

export interface Place extends Start {
  file: string;
}

export interface CopyIndex {
  lines(file: string): CopyLines;
  findUncommon(keys: readonly number[]): Iterable<Place>;
}

export const COMMON_FROM = 60;
const MIN_START_TOKENS = 20;

export function possibleStarts({ hashes, tokens }: CopyLines): Start[] {
  const starts: Start[] = [];
  for (let line = 0; line < hashes.length; line++) {
    const run = new Hasher();
    let size = 0;
    for (let at = line; at < hashes.length && size < MIN_START_TOKENS; at++) {
      run.number(hashes[at]!);
      size += tokens[at]!;
    }
    if (size >= MIN_START_TOKENS) starts.push({ key: run.bits53(), line });
  }
  return starts;
}

export function copiesOf(
  file: string,
  index: CopyIndex,
  isWanted: (other: string) => boolean = () => true,
): FileCopy[] {
  const linesByKey = Map.groupBy(
    possibleStarts(index.lines(file)),
    ({ key }) => key,
  );
  const pairsByFile = new Map<string, Pair[]>();
  for (const other of index.findUncommon([...linesByKey.keys()])) {
    if (!isWanted(other.file)) continue;
    const pairs = pairsByFile.get(other.file) ?? [];
    pairsByFile.set(other.file, pairs);
    for (const { line } of linesByKey.get(other.key)!) {
      if (other.file > file) pairs.push([line, other.line]);
      else if (other.file < file || other.line < line) {
        pairs.push([other.line, line]);
      }
    }
  }
  return [...pairsByFile].flatMap(([other, pairs]) => {
    const [fileA, fileB] = other < file ? [other, file] : [file, other];
    return copiesBetween(index.lines(fileA), index.lines(fileB), pairs).map(
      (copy) => ({ fileA, fileB, ...copy }),
    );
  });
}

function repeatedKeys(files: Iterable<CopyLines>): Set<number> {
  const keys = Float64Array.from(
    [...files].flatMap((lines) => possibleStarts(lines).map(({ key }) => key)),
  ).sort();
  return new Set(keys.filter((key, at) => key === keys[at + 1]));
}

export function indexCopyLines(
  files: ReadonlyMap<string, CopyLines>,
  isUseful: (key: number) => boolean = () => true,
): CopyIndex {
  const places = new Map<number, Place[]>();
  for (const [file, lines] of files) {
    for (const { key, line } of possibleStarts(lines)) {
      if (!isUseful(key)) continue;
      const known = places.get(key);
      if (known) known.push({ key, file, line });
      else places.set(key, [{ key, file, line }]);
    }
  }
  return {
    lines: (file) => files.get(file)!,
    findUncommon: (keys) =>
      keys
        .map((key) => places.get(key) ?? [])
        .filter((found) => found.length <= COMMON_FROM)
        .flat(),
  };
}

export function findCopies(files: ReadonlyMap<string, CopyLines>): FileCopy[] {
  const repeated = repeatedKeys(files.values());
  const index = indexCopyLines(files, (key) => repeated.has(key));
  return [...files.keys()].flatMap((file) =>
    copiesOf(file, index, (other) => other >= file),
  );
}
