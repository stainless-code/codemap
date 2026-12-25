import { hasOtherContent } from "../../src/copies/compare";
import type { Copy } from "../../src/copies/compare";
import { differencesOf } from "../../src/copies/differences";
import type { CodeOfFile } from "../../src/copies/differences";
import { findCopies } from "../../src/copies/find-copies";
import { groupCopies } from "../../src/copies/group-copies";
import { extractCopyLines } from "../../src/extractors/copy-lines";
import { buildLineMap } from "../../src/extractors/offsets";
import { isListed, parse } from "./corpus";
import type { Corpus } from "./corpus";

function readCode(file: string, source: string): CodeOfFile {
  const origin = { starts: [], ends: [], sourceLines: [], texts: new Map() };
  const program = parse(file, source)!;
  const lines = extractCopyLines(program, buildLineMap(source), origin);
  return { lines, origin };
}

export function* statementsOf({ sources, lines }: Corpus): Generator<string> {
  const known = new Map<string, CodeOfFile>();
  const codeOf = (file: string): CodeOfFile => {
    const code = known.get(file) ?? readCode(file, sources.get(file)!);
    known.set(file, code);
    return code;
  };
  const say = (fileA: string, fileB: string, copy: Copy) => {
    const said = differencesOf(codeOf(fileA), codeOf(fileB), copy);
    return {
      ...said,
      a: { file: fileA, ...said.a },
      b: { file: fileB, ...said.b },
    };
  };
  const copies = findCopies(lines);
  for (const copy of copies) {
    const statement = say(copy.fileA, copy.fileB, copy);
    yield JSON.stringify({ otherPlaces: 1, statements: [statement] });
  }
  for (const isWanted of [isListed, hasOtherContent]) {
    const groups = groupCopies(copies, (file) => lines.get(file)!, isWanted);
    for (const { reference, places } of groups) {
      const statements = places.map(({ file, copy }) =>
        say(reference.file, file, copy),
      );
      yield JSON.stringify({ otherPlaces: places.length, statements });
    }
  }
}
