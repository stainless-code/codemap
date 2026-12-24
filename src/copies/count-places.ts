import { MIN_SIMILARITY } from "./compare";
import type { CopySide } from "./compare";
import { sliceLines, sumTokens } from "./copy-lines";
import type { CopyLines } from "./copy-lines";
import { copiesOf } from "./find-copies";
import type { CopyIndex, FileCopy } from "./find-copies";

const CODE = "";

function placesFromPartsInOrder(
  code: CopyLines,
  parts: readonly FileCopy[],
): number {
  const needed = MIN_SIMILARITY * sumTokens(code, 0, code.tokens.length);
  let places = 0;
  let found = 0;
  let [endOfCode, endInFile] = [-1, -1];
  for (const { a, b } of parts.toSorted(
    (x, y) => x.b.firstLine - y.b.firstLine || y.tokens - x.tokens,
  )) {
    const isRepeat = a.firstLine <= endOfCode;
    const isOverlap = b.firstLine <= endInFile;
    if (isOverlap && !isRepeat) continue;
    if (isRepeat && !isOverlap) {
      if (found >= needed) places++;
      [found, endOfCode] = [0, -1];
    }
    found += sumTokens(
      code,
      Math.max(a.firstLine, endOfCode + 1),
      a.lastLine + 1,
    );
    endOfCode = Math.max(endOfCode, a.lastLine);
    endInFile = Math.max(endInFile, b.lastLine);
  }
  return found >= needed ? places + 1 : places;
}

export function countPlaces(
  lines: CopyLines,
  { firstLine, lastLine }: CopySide,
  index: CopyIndex,
): number {
  const code = sliceLines(lines, firstLine, lastLine + 1);
  const parts = copiesOf(CODE, {
    lines: (file) => (file === CODE ? code : index.lines(file)),
    findUncommon: (keys) => index.findUncommon(keys),
  });
  return [...Map.groupBy(parts, ({ fileB }) => fileB).values()]
    .map((inFile) => placesFromPartsInOrder(code, inFile))
    .reduce((total, places) => total + places, 0);
}
