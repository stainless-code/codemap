import type { CopyLines, Origin } from "../copies/copy-lines";
import { differencesOf } from "../copies/differences";
import type { CodeOfFile, Differences } from "../copies/differences";
import { findCopies } from "../copies/find-copies";
import type { FileCopy } from "../copies/find-copies";
import { extractCopyLines } from "../extractors/copy-lines";
import { buildLineMap } from "../extractors/offsets";
import { oxcParser } from "../lazy-packages";

export function copyLinesFrom(source: string, origin?: Origin): CopyLines {
  const { program, errors } = oxcParser().parseSync("code.tsx", source, {
    lang: "tsx",
    preserveParens: false,
  });
  if (errors.length > 0) throw new Error(errors[0]!.message);
  return extractCopyLines(program, buildLineMap(source), origin);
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

function codeFrom(source: string): CodeOfFile {
  const origin = { starts: [], ends: [], sourceLines: [], texts: new Map() };
  return { lines: copyLinesFrom(source, origin), origin };
}

export function differencesIn(files: Record<string, string>): Differences {
  const [copy] = copiesIn(files);
  const [a, b] = [files[copy!.fileA]!, files[copy!.fileB]!];
  return differencesOf(codeFrom(a), codeFrom(b), copy!);
}

export const placesOf = ({ fileA, fileB, a, b }: FileCopy): string[] => [
  `${fileA}:${a.startLine}-${a.endLine}`,
  `${fileB}:${b.startLine}-${b.endLine}`,
];
