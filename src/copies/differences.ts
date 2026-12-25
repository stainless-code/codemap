import type { Copy, CopySide } from "./compare";
import type { CopyLines, Origin } from "./copy-lines";
import type { Pair } from "./line-pairs";

export interface CodeOfFile {
  lines: CopyLines;
  origin: Origin;
}

export interface Range {
  start: number;
  end: number;
}

export interface OnlyHere extends Range {
  except: Range[];
}

export interface SideOfCopy extends Range {
  startLine: number;
  endLine: number;
  onlyHere: OnlyHere[];
  linesOnlyHere: number;
}

export interface Differences {
  a: SideOfCopy;
  b: SideOfCopy;
  names: [a: string, b: string][];
  values: [a: string, b: string][];
}

function sideWithDifferences(
  { lines, origin }: CodeOfFile,
  { firstLine, lastLine, startLine, endLine }: CopySide,
  matched: ReadonlySet<number>,
): SideOfCopy {
  const rangeOf = (line: number): Range => ({
    start: origin.starts[line]!,
    end: origin.ends[line]!,
  });
  const pieceOfLine = new Map<number, OnlyHere>();
  const sourceLines = new Set<number>();
  let end = 0;
  for (let line = firstLine; line <= lastLine; line++) {
    end = Math.max(end, origin.ends[line]!);
    const around = pieceOfLine.get(lines.parents[line]!);
    if (matched.has(line)) around?.except.push(rangeOf(line));
    else {
      pieceOfLine.set(line, around ?? { ...rangeOf(line), except: [] });
      for (const at of origin.sourceLines[line]!) sourceLines.add(at);
    }
  }
  return {
    start: origin.starts[firstLine]!,
    end,
    startLine,
    endLine,
    onlyHere: [...new Set(pieceOfLine.values())],
    linesOnlyHere: sourceLines.size,
  };
}

function changesIn(
  a: CodeOfFile,
  b: CodeOfFile,
  pairs: readonly Pair[],
  column: "names" | "values",
): [a: string, b: string][] {
  const offsets = column === "names" ? "nameOffsets" : "valueOffsets";
  const changes = new Map<string, [a: string, b: string]>();
  for (const [lineA, lineB] of pairs) {
    if (a.lines.hashes[lineA] !== b.lines.hashes[lineB]) continue;
    const startA = a.lines[offsets][lineA]!;
    const startB = b.lines[offsets][lineB]!;
    const count = a.lines[offsets][lineA + 1]! - startA;
    for (let at = 0; at < count; at++) {
      const hashA = a.lines[column][startA + at]!;
      const hashB = b.lines[column][startB + at]!;
      if (hashA === hashB) continue;
      changes.set(`${hashA} ${hashB}`, [
        a.origin.texts.get(hashA)!,
        b.origin.texts.get(hashB)!,
      ]);
    }
  }
  return [...changes.values()];
}

export function differencesOf(
  a: CodeOfFile,
  b: CodeOfFile,
  copy: Copy,
): Differences {
  const { pairs } = copy;
  return {
    a: sideWithDifferences(a, copy.a, new Set(pairs.map(([line]) => line))),
    b: sideWithDifferences(b, copy.b, new Set(pairs.map(([, line]) => line))),
    names: changesIn(a, b, pairs, "names"),
    values: changesIn(a, b, pairs, "values"),
  };
}
