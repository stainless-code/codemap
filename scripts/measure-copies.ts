#!/usr/bin/env bun
import { parseArgs } from "node:util";

import { MIN_COPY_TOKENS } from "../src/copies/compare";
import { findCopies } from "../src/copies/find-copies";
import { LISTED_FROM_TOKENS, readCorpus, REPOSITORIES } from "./copies/corpus";
import type { Corpus } from "./copies/corpus";
import {
  LABELS,
  printCode,
  readLabels,
  sampleWithEachFileOnce,
  stillFound,
  writeLabels,
} from "./copies/labels";
import type { Label } from "./copies/labels";
import { KINDS, plantCopies } from "./copies/planted";
import type { PlantedCopy } from "./copies/planted";
import { measureSpeed } from "./copies/speed";
import { checkUnchanged } from "./copies/unchanged";

const MAX_UPDATE_MS = 50;
const SETS = ["tuning", "held-out"] as const;

const USAGE = `usage: bun scripts/measure-copies.ts <command> [<repository or set>...]

Repositories: ${Object.keys(REPOSITORIES).join(", ")}
Sets: ${SETS.join(", ")}. Without one, all repositories.

  labels      how many labelled findings are copies, and which of them are still found
  sample      add a random sample of findings to ${LABELS}
  sheet       print the code of the labelled findings, without label and reason
  planted     hide changed copies in the code and count which are found
  unchanged   rename, move and reformat code and count places before and after
  speed       time, memory and index size, and the time after one changed file

The repositories are cloned into the temporary folder and stay there.`;

const percent = (part: number, whole: number): string =>
  whole === 0 ? "–" : `${((100 * part) / whole).toFixed(1)} %`;
const milliseconds = (value: number): string => `${value.toFixed(1)} ms`;
const megabytes = (bytes: number): string => `${Math.round(bytes / 1e6)} MB`;

function printTable(header: string[], rows: string[][]): void {
  for (const row of [header, header.map(() => "---"), ...rows]) {
    console.log(`| ${row.join(" | ")} |`);
  }
}

function repositoriesFrom(names: readonly string[]): string[] {
  const all = Object.keys(REPOSITORIES);
  if (names.length === 0) return all;
  return all.filter(
    (name) => names.includes(name) || names.includes(REPOSITORIES[name]!.set),
  );
}

function showLabels(repositories: readonly string[]): void {
  const labels = readLabels().filter(({ repository }) =>
    repositories.includes(repository),
  );
  const rows = SETS.flatMap((set) =>
    (["listed", "stored"] as const).flatMap((size) =>
      (["code", "test"] as const).map((kind) => {
        const known = labels.filter(
          (label) =>
            REPOSITORIES[label.repository]!.set === set &&
            label.size === size &&
            label.kind === kind,
        );
        const copies = known.filter(({ copy }) => copy === "yes").length;
        return [
          set,
          size === "listed"
            ? `from ${LISTED_FROM_TOKENS} tokens`
            : `${MIN_COPY_TOKENS} to ${LISTED_FROM_TOKENS}`,
          kind,
          String(known.length),
          String(copies),
          percent(copies, known.length),
        ];
      }),
    ),
  );
  printTable(["Set", "Size", "Kind", "Labelled", "Copies", "Share"], rows);
  for (const name of repositories) {
    const copies = findCopies(readCorpus(name).lines);
    for (const label of labels.filter(
      ({ repository }) => repository === name,
    )) {
      if (stillFound(copies, label) === (label.copy === "yes")) continue;
      const change =
        label.copy === "yes" ? "no longer found" : "found, no copy";
      console.log(`${change}: ${name} ${label.a} and ${label.b}`);
    }
  }
}

function addSample(corpora: Iterable<Corpus>): void {
  const known = readLabels();
  const isKnown = (label: Label): boolean =>
    known.some(({ a, b }) => a === label.a && b === label.b);
  for (const corpus of corpora) {
    known.push(
      ...sampleWithEachFileOnce(corpus).filter((label) => !isKnown(label)),
    );
  }
  writeLabels(known);
}

function printSheet(corpora: Iterable<Corpus>): void {
  const labels = readLabels();
  for (const corpus of corpora) {
    for (const label of labels) {
      if (label.repository !== corpus.name) continue;
      console.log(`\n## ${corpus.name}\na: ${label.a}\nb: ${label.b}\n`);
      printCode(corpus, label);
    }
  }
}

function showPlanted(corpora: Iterable<Corpus>): void {
  const planted = [...corpora].flatMap(plantCopies);
  const row = (name: string, copies: readonly PlantedCopy[]): string[] => [
    name,
    ...[0, 1, 2, 3].flatMap((changes) => {
      const some = copies.filter((copy) => copy.changes === changes);
      const found = some.filter(({ foundTokens }) => foundTokens > 0).length;
      return `${percent(found, some.length)} of ${some.length}`;
    }),
  ];
  const sizes = [75, 100, 150, 200, Infinity];
  printTable(
    ["Found", "No change", "1 line", "2 lines", "3 lines"],
    [
      ...KINDS.map((kind) =>
        row(
          kind,
          planted.filter((copy) => copy.kind === kind),
        ),
      ),
      ...sizes.slice(1).map((below, at) =>
        row(
          `${sizes[at]} to ${below} tokens`,
          planted.filter(
            ({ originalTokens }) =>
              originalTokens >= sizes[at]! && originalTokens < below,
          ),
        ),
      ),
    ],
  );
  const changed = planted.filter(({ changes }) => changes > 0);
  const share = (from: number): string =>
    percent(
      changed.filter(({ foundTokens }) => foundTokens >= from).length,
      changed.length,
    );
  console.log(
    `\n${changed.length} copies with one to three changed lines: ${share(1)} found, ${share(LISTED_FROM_TOKENS)} with ${LISTED_FROM_TOKENS} tokens or more.`,
  );
}

function showUnchanged(corpora: Iterable<Corpus>): void {
  const rows: string[][] = [];
  const morePlaces: string[] = [];
  for (const corpus of corpora) {
    for (const result of checkUnchanged(corpus)) {
      rows.push([
        corpus.name,
        result.change,
        String(result.files),
        String(result.sides),
        String(result.morePlaces.length),
      ]);
      morePlaces.push(...result.morePlaces);
    }
  }
  printTable(
    ["Repository", "Change", "Changed files", "Sides checked", "More places"],
    rows,
  );
  console.log(morePlaces.join("\n"));
}

function showSpeed(corpora: Iterable<Corpus>): void {
  for (const corpus of corpora) {
    const { copies, findMs, changed, indexBytes, memoryAfterBytes } =
      measureSpeed(corpus);
    const times = changed
      .map(({ copiesMs }) => copiesMs)
      .toSorted((x, y) => x - y);
    const at = (share: number): string =>
      milliseconds(times[Math.floor(share * (times.length - 1))]!);
    console.log(
      `\n${corpus.name}: ${corpus.lines.size} files, ${copies.length} copies, ${copies.filter(({ tokens }) => tokens >= LISTED_FROM_TOKENS).length} from ${LISTED_FROM_TOKENS} tokens
parse ${milliseconds(corpus.parseMs)}, write the lines ${milliseconds(corpus.walkMs)}, compare all ${milliseconds(findMs)}
memory before ${megabytes(corpus.memoryBytes)}, after ${megabytes(memoryAfterBytes)}; index ${megabytes(indexBytes)}
one changed file, for each file: median ${at(0.5)}, 99 % ${at(0.99)}, slowest ${at(1)}`,
    );
    const slow = changed.filter(({ copiesMs }) => copiesMs >= MAX_UPDATE_MS);
    console.log(`${slow.length} files need ${MAX_UPDATE_MS} ms or more`);
    for (const { file, copiesMs, parseMs } of slow) {
      console.log(
        `  ${file}: ${milliseconds(copiesMs)}, and ${milliseconds(parseMs)} to parse`,
      );
    }
  }
}

const COMMANDS: Record<string, (corpora: Iterable<Corpus>) => void> = {
  sample: addSample,
  sheet: printSheet,
  planted: showPlanted,
  unchanged: showUnchanged,
  speed: showSpeed,
};

const { positionals } = parseArgs({ allowPositionals: true });
const [command = "", ...names] = positionals;
const repositories = repositoriesFrom(names);
if (command === "labels") showLabels(repositories);
else if (Object.hasOwn(COMMANDS, command) && repositories.length > 0) {
  COMMANDS[command]!(repositories.values().map(readCorpus));
} else {
  console.error(USAGE);
  process.exit(2);
}
