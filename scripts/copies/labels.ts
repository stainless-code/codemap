import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { hasOtherContent } from "../../src/copies/compare";
import type { CopySide } from "../../src/copies/compare";
import { findCopies } from "../../src/copies/find-copies";
import type { FileCopy } from "../../src/copies/find-copies";
import { FIXTURES, isTest, LONG_FROM_TOKENS, REPOSITORIES } from "./corpus";
import type { Corpus } from "./corpus";
import { seededRandom, shuffled } from "./syntax";

export const LABELS = join(FIXTURES, "labels.tsv");
const COLUMNS = [
  "repository",
  "tokens",
  "kind",
  "a",
  "b",
  "copy",
  "why",
  "judge",
  "ember",
  "gemini",
] as const;
export const READERS = ["copy", "judge", "ember", "gemini"] as const;
const FRESH_LISTED = 40;
const FRESH_LEFT_OUT = 15;
const PER_KIND = { "from 75": 15, "50 to 75": 5 };

type Answer = "yes" | "no" | "unsure" | "?";

export interface Label extends Record<(typeof READERS)[number], Answer> {
  repository: string;
  tokens: "from 75" | "50 to 75";
  kind: "code" | "test";
  a: string;
  b: string;
  why: string;
}

export function readLabels(): Label[] {
  const [, ...rows] = readFileSync(LABELS, "utf8").trim().split("\n");
  return rows.map((row) => {
    const cells = row.split("\t");
    return Object.fromEntries(
      COLUMNS.map((column, at) => [column, cells[at]]),
    ) as unknown as Label;
  });
}

export function writeLabels(labels: readonly Label[]): void {
  const rows = labels.map((label) =>
    COLUMNS.map((column) => label[column]).join("\t"),
  );
  writeFileSync(LABELS, `${[COLUMNS.join("\t"), ...rows].join("\n")}\n`);
}

const placeOf = (file: string, { startLine, endLine }: CopySide): string =>
  `${file}:${startLine}-${endLine}`;

function readPlace(place: string) {
  const [, file, start, end] = /^(.*):(\d+)-(\d+)$/.exec(place)!;
  return { file: file!, startLine: Number(start), endLine: Number(end) };
}

function labelFor(repository: string, copy: FileCopy): Label {
  return {
    repository,
    tokens: copy.tokens >= LONG_FROM_TOKENS ? "from 75" : "50 to 75",
    kind: isTest(copy.fileA) || isTest(copy.fileB) ? "test" : "code",
    a: placeOf(copy.fileA, copy.a),
    b: placeOf(copy.fileB, copy.b),
    why: "",
    copy: "?",
    judge: "?",
    ember: "?",
    gemini: "?",
  };
}

function takeEachFileOnce(
  copies: readonly FileCopy[],
  count: number,
  usedFiles: Set<string>,
): FileCopy[] {
  const taken: FileCopy[] = [];
  for (const copy of copies) {
    if (taken.length === count) break;
    if (usedFiles.has(copy.fileA) || usedFiles.has(copy.fileB)) continue;
    usedFiles.add(copy.fileA).add(copy.fileB);
    taken.push(copy);
  }
  const others = copies.filter((copy) => !taken.includes(copy));
  return [...taken, ...others.slice(0, count - taken.length)];
}

function sampleOfFresh({ name, lines }: Corpus): Label[] {
  const random = seededRandom(7);
  const copies = shuffled(findCopies(lines), random).filter(
    (copy) => labelFor(name, copy).kind === "code",
  );
  const [leftOut, listed] = [
    copies.filter(hasOtherContent),
    copies.filter((copy) => !hasOtherContent(copy)),
  ];
  const sample = [
    ...takeEachFileOnce(listed, FRESH_LISTED, new Set()),
    ...takeEachFileOnce(leftOut, FRESH_LEFT_OUT, new Set()),
  ];
  return shuffled(sample, random).map((copy) => labelFor(name, copy));
}

function sampleOfEachKind({ name, lines }: Corpus): Label[] {
  const usedFiles = new Set<string>();
  const copies = shuffled(findCopies(lines), seededRandom(7));
  return Object.entries(PER_KIND).flatMap(([tokens, count]) =>
    ["code", "test"].flatMap((kind) => {
      const ofKind = copies.filter((copy) => {
        const label = labelFor(name, copy);
        return label.tokens === tokens && label.kind === kind;
      });
      return takeEachFileOnce(ofKind, count, usedFiles).map((copy) =>
        labelFor(name, copy),
      );
    }),
  );
}

export const sampleOf = (corpus: Corpus): Label[] =>
  REPOSITORIES[corpus.name]!.set === "fresh"
    ? sampleOfFresh(corpus)
    : sampleOfEachKind(corpus);

function overlaps(file: string, side: CopySide, place: string): boolean {
  const wanted = readPlace(place);
  return (
    file === wanted.file &&
    side.startLine <= wanted.endLine &&
    side.endLine >= wanted.startLine
  );
}

export function findingsAt(
  copies: readonly FileCopy[],
  { a, b }: Label,
): FileCopy[] {
  return copies.filter(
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
