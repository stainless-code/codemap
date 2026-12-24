import type { CopyLines } from "../copies/copy-lines";
import { findCopies } from "../copies/find-copies";
import type { FileCopy } from "../copies/find-copies";
import { extractCopyLines } from "../extractors/copy-lines";
import { buildLineMap } from "../extractors/offsets";
import { oxcParser } from "../lazy-packages";

export function copyLinesFrom(source: string): CopyLines {
  const { program, errors } = oxcParser().parseSync("code.tsx", source, {
    lang: "tsx",
    preserveParens: false,
  });
  if (errors.length > 0) throw new Error(errors[0]!.message);
  return extractCopyLines(program, buildLineMap(source));
}

export function linesOfFiles(
  files: Record<string, string>,
): Map<string, CopyLines> {
  return new Map(
    Object.entries(files).map(([file, source]) => [
      file,
      copyLinesFrom(source),
    ]),
  );
}

export function copiesIn(files: Record<string, string>): FileCopy[] {
  return findCopies(linesOfFiles(files));
}

export const placesOf = ({ fileA, fileB, a, b }: FileCopy): string[] => [
  `${fileA}:${a.startLine}-${a.endLine}`,
  `${fileB}:${b.startLine}-${b.endLine}`,
];
