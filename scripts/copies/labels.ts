import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { CopySide } from "../../src/copies/compare";
import { findCopies } from "../../src/copies/find-copies";
import type { FileCopy } from "../../src/copies/find-copies";
import { FIXTURES, isTest, LISTED_FROM_TOKENS } from "./corpus";
import type { Corpus } from "./corpus";
import { seededRandom, shuffled } from "./syntax";

export const LABELS = join(FIXTURES, "labels.tsv");
const COLUMNS = "repository\tsize\tkind\ta\tb\tcopy\twhy";
const PER_STRATUM = { listed: 15, stored: 5 };

export interface Label {
  repository: string;
  size: "listed" | "stored";
  kind: "code" | "test";
  a: string;
  b: string;
  copy: "yes" | "no" | "?";
  why: string;
}

export function readLabels(): Label[] {
  const [, ...rows] = readFileSync(LABELS, "utf8").trim().split("\n");
  return rows.map((row) => {
    const [repository, size, kind, a, b, copy, why] = row.split("\t");
    return { repository, size, kind, a, b, copy, why } as Label;
  });
}

export function writeLabels(labels: readonly Label[]): void {
  const rows = labels.map(({ repository, size, kind, a, b, copy, why }) =>
    [repository, size, kind, a, b, copy, why].join("\t"),
  );
  writeFileSync(LABELS, `${[COLUMNS, ...rows].join("\n")}\n`);
}

const placeOf = (file: string, { startLine, endLine }: CopySide): string =>
  `${file}:${startLine}-${endLine}`;

function readPlace(place: string) {
  const [, file, start, end] = /^(.*):(\d+)-(\d+)$/.exec(place)!;
  return { file: file!, startLine: Number(start), endLine: Number(end) };
}

export function sampleWithEachFileOnce(corpus: Corpus): Label[] {
  const usedFiles = new Set<string>();
  const counts = new Map<string, number>();
  const sample: Label[] = [];
  for (const copy of shuffled(findCopies(corpus.lines), seededRandom(7))) {
    const size = copy.tokens >= LISTED_FROM_TOKENS ? "listed" : "stored";
    const kind = isTest(copy.fileA) || isTest(copy.fileB) ? "test" : "code";
    const count = counts.get(size + kind) ?? 0;
    const isKnown = usedFiles.has(copy.fileA) || usedFiles.has(copy.fileB);
    if (count === PER_STRATUM[size] || isKnown) continue;
    counts.set(size + kind, count + 1);
    usedFiles.add(copy.fileA).add(copy.fileB);
    sample.push({
      repository: corpus.name,
      size,
      kind,
      a: placeOf(copy.fileA, copy.a),
      b: placeOf(copy.fileB, copy.b),
      copy: "?",
      why: "",
    });
  }
  return sample;
}

function overlaps(file: string, side: CopySide, place: string): boolean {
  const wanted = readPlace(place);
  return (
    file === wanted.file &&
    side.startLine <= wanted.endLine &&
    side.endLine >= wanted.startLine
  );
}

export function stillFound(
  copies: readonly FileCopy[],
  { a, b }: Label,
): boolean {
  return copies.some(
    (copy) =>
      (overlaps(copy.fileA, copy.a, a) && overlaps(copy.fileB, copy.b, b)) ||
      (overlaps(copy.fileA, copy.a, b) && overlaps(copy.fileB, copy.b, a)),
  );
}

export function printCode(corpus: Corpus, { a, b }: Label): void {
  const folder = mkdtempSync(join(tmpdir(), "codemap-copies-sheet-"));
  try {
    for (const [name, place] of Object.entries({ a, b })) {
      const { file, startLine, endLine } = readPlace(place);
      const lines = corpus.sources.get(file)!.split("\n");
      const code = lines.slice(startLine - 1, endLine).join("\n");
      writeFileSync(join(folder, name), `${code}\n`);
    }
    const difference = spawnSync(
      "git",
      ["diff", "--no-index", "-w", "a", "b"],
      {
        cwd: folder,
        encoding: "utf8",
      },
    ).stdout;
    console.log(readFileSync(join(folder, "a"), "utf8"));
    const changes = difference.split("\n").slice(4).join("\n");
    console.log(
      changes ? `Changes from a to b:\n${changes}` : "b is the same.",
    );
  } finally {
    rmSync(folder, { recursive: true });
  }
}
