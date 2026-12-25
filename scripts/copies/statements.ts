import { differencesOf } from "../../src/copies/differences";
import type { CodeOfFile } from "../../src/copies/differences";
import { findCopies } from "../../src/copies/find-copies";
import { extractCopyLines } from "../../src/extractors/copy-lines";
import { buildLineMap } from "../../src/extractors/offsets";
import { parse } from "./corpus";
import type { Corpus } from "./corpus";

function readCode(file: string, source: string): CodeOfFile {
  const origin = { starts: [], ends: [], sourceLines: [], texts: new Map() };
  const program = parse(file, source)!;
  const lines = extractCopyLines(program, buildLineMap(source), origin);
  return { lines, origin };
}

export function statementsOf({ sources, lines }: Corpus): string[] {
  const known = new Map<string, CodeOfFile>();
  const codeOf = (file: string): CodeOfFile => {
    const code = known.get(file) ?? readCode(file, sources.get(file)!);
    known.set(file, code);
    return code;
  };
  return findCopies(lines).map((copy) => {
    const { fileA, fileB } = copy;
    const said = differencesOf(codeOf(fileA), codeOf(fileB), copy);
    return JSON.stringify({
      ...said,
      a: { file: fileA, ...said.a },
      b: { file: fileB, ...said.b },
    });
  });
}
