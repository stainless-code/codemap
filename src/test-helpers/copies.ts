import type { Copy } from "../copies/compare";
import type { CopyLines, Origin } from "../copies/copy-lines";
import { differencesOf } from "../copies/differences";
import type { CodeOfFile, Differences } from "../copies/differences";
import { COMMON_FROM, findCopies, possibleStarts } from "../copies/find-copies";
import type { FileCopy, Place } from "../copies/find-copies";
import { groupCopies } from "../copies/group-copies";
import type { CopyGroup } from "../copies/group-copies";
import type { ChangeableCopyIndex } from "../copies/project-copies";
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

export class CopyIndexInMemory implements ChangeableCopyIndex {
  readonly #files = new Map<string, CopyLines>();
  readonly #placesOfKey = new Map<number, Place[]>();

  constructor(files: ReadonlyMap<string, CopyLines>) {
    for (const [file, lines] of files) this.replace(file, lines);
  }

  replace(file: string, after: CopyLines | undefined): CopyLines | undefined {
    const before = this.#files.get(file);
    for (const { key } of before ? possibleStarts(before) : []) {
      const others = this.#placesOfKey.get(key)!;
      this.#placesOfKey.set(
        key,
        others.filter((place) => place.file !== file),
      );
    }
    for (const start of after ? possibleStarts(after) : []) {
      const places = this.#placesOfKey.get(start.key) ?? [];
      this.#placesOfKey.set(start.key, places);
      places.push({ ...start, file });
    }
    if (after) this.#files.set(file, after);
    else this.#files.delete(file);
    return before;
  }

  lines(file: string): CopyLines {
    return this.#files.get(file)!;
  }

  findUncommon(keys: readonly number[]): Place[] {
    return keys
      .map((key) => this.#placesOfKey.get(key) ?? [])
      .filter((places) => places.length <= COMMON_FROM)
      .flat();
  }

  countPlaces(keys: readonly number[]): Map<number, number> {
    return new Map(
      keys.map((key) => [key, this.#placesOfKey.get(key)?.length ?? 0]),
    );
  }

  filesWith(key: number): string[] {
    const places = this.#placesOfKey.get(key) ?? [];
    return [...new Set(places.map(({ file }) => file))];
  }

  all(): ReadonlyMap<string, CopyLines> {
    return this.#files;
  }
}

export function groupsIn(
  files: Record<string, string>,
  isWanted?: (copy: Copy) => boolean,
): CopyGroup[] {
  const lines = linesOfFiles(files);
  return groupCopies(findCopies(lines), (file) => lines.get(file)!, isWanted);
}

export const describeGroups = (groups: readonly CopyGroup[]): string[] =>
  groups
    .map(({ reference, places }) =>
      [
        `${reference.file}:${reference.startLine}-${reference.endLine}`,
        ...places.map(
          ({ file, startLine, endLine, copy }) =>
            `${file}:${startLine}-${endLine} ${copy.similarity} ${copy.changedNames} ${copy.changedValues}`,
        ),
      ].join(", "),
    )
    .toSorted();
