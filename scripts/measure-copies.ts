#!/usr/bin/env bun
import { parseArgs } from "node:util";

import { hasOtherContent } from "../src/copies/compare";
import { findCopies } from "../src/copies/find-copies";
import { LONG_FROM_TOKENS, readCorpus, REPOSITORIES } from "./copies/corpus";
import type { Corpus } from "./copies/corpus";
import {
  findingsAt,
  LABELS,
  printCode,
  readLabels,
  sampleOf,
  writeLabels,
} from "./copies/labels";
import type { Label } from "./copies/labels";
import { CHANGED_TEXTS, KINDS, plantCopies } from "./copies/planted";
import type { PlantedCopy } from "./copies/planted";
import { measureSpeed } from "./copies/speed";
import { checkUnchanged } from "./copies/unchanged";

const MAX_UPDATE_MS = 50;
const SETS = ["tuning", "held-out", "fresh"] as const;

const USAGE = `usage: bun scripts/measure-copies.ts <command> [<repository or set>...]

Repositories: ${Object.keys(REPOSITORIES).join(", ")}
Sets: ${SETS.join(", ")}. Without one, all repositories.

  labels      how many labelled findings are copies, and how many of them are listed
  sample      add a random sample of findings to ${LABELS}
  sheet       print the code of the labelled findings, without label and reason
  planted     hide changed copies in the code and count which are found and listed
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

interface CheckedLabel extends Label {
  isListed: boolean;
}

function checkLabels(repositories: readonly string[]): CheckedLabel[] {
  const labels = readLabels();
  return repositories.flatMap((name) => {
    const copies = findCopies(readCorpus(name).lines);
    return labels
      .filter(({ repository }) => repository === name)
      .map((label) => {
        const found = findingsAt(copies, label);
        if (found.length === 0) {
          console.log(`no longer found: ${name} ${label.a} and ${label.b}`);
        }
        return {
          ...label,
          isListed: found.some((copy) => !hasOtherContent(copy)),
        };
      });
  });
}

function showLabels(repositories: readonly string[]): void {
  const labels = checkLabels(repositories);
  const share = (
    some: readonly CheckedLabel[],
    reader: "copy" | "judge",
  ): string => {
    const read = some.filter((label) => label[reader] !== "?");
    const copies = read.filter((label) => label[reader] === "yes");
    return `${copies.length} of ${read.length} (${percent(copies.length, read.length)})`;
  };
  const rows = SETS.flatMap((set) =>
    (["from 75", "50 to 75"] as const).flatMap((tokens) =>
      (["code", "test"] as const).flatMap((kind) =>
        [true, false].map((isListed) => {
          const some = labels.filter(
            (label) =>
              REPOSITORIES[label.repository]!.set === set &&
              label.tokens === tokens &&
              label.kind === kind &&
              label.isListed === isListed,
          );
          return [
            set,
            tokens,
            kind,
            isListed ? "yes" : "no",
            String(some.length),
            share(some, "copy"),
            share(some, "judge"),
          ];
        }),
      ),
    ),
  );
  printTable(
    ["Set", "Tokens", "Kind", "Listed", "Findings", "Author", "Judge"],
    rows.filter((row) => row[4] !== "0"),
  );
  for (const { repository, a, b, copy, judge, isListed } of labels) {
    const answer = judge === "?" ? copy : judge;
    if (answer === "?" || (answer === "yes") === isListed) continue;
    const change = isListed ? "listed, no copy" : "left out, but a copy";
    console.log(`${change}: ${repository} ${a} and ${b}`);
  }
}

function addSample(corpora: Iterable<Corpus>): void {
  const known = readLabels();
  const isKnown = (label: Label): boolean =>
    known.some(({ a, b }) => a === label.a && b === label.b);
  for (const corpus of corpora) {
    known.push(...sampleOf(corpus).filter((label) => !isKnown(label)));
  }
  writeLabels(known);
}

function printSheet(corpora: Iterable<Corpus>): void {
  const labels = readLabels();
  for (const corpus of corpora) {
    for (const [at, label] of labels.entries()) {
      if (label.repository !== corpus.name) continue;
      console.log(
        `\n## ${at + 1} ${corpus.name}\na: ${label.a}\nb: ${label.b}\n`,
      );
      printCode(corpus, label);
    }
  }
}

function showPlanted(corpora: Iterable<Corpus>): void {
  const planted = [...corpora].flatMap(plantCopies);
  const columns = [
    ...[0, 1, 2, 3].map((changes) => ({ changed: "lines", changes })),
    ...CHANGED_TEXTS.map((changes) => ({ changed: "texts", changes })),
  ];
  const row = (name: string, copies: readonly PlantedCopy[]): string[] => [
    name,
    ...columns.map(({ changed, changes }) => {
      const some = copies.filter(
        (copy) => copy.changed === changed && copy.changes === changes,
      );
      const found = some.filter(({ foundTokens }) => foundTokens > 0);
      const listed = some.filter(({ isListed }) => isListed);
      return `${percent(found.length, some.length)}, listed ${percent(listed.length, some.length)}, of ${some.length}`;
    }),
  ];
  const sizes = [LONG_FROM_TOKENS, 100, 150, 200, Infinity];
  printTable(
    [
      "Found",
      ...columns.map(({ changed, changes }) => `${changes} ${changed}`),
    ],
    [
      row("all", planted),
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
  const changed = planted.filter(
    (copy) => copy.changed === "lines" && copy.changes > 0,
  );
  const share = (isCounted: (copy: PlantedCopy) => boolean): string =>
    percent(changed.filter(isCounted).length, changed.length);
  console.log(
    `\n${changed.length} copies with one to three changed lines: ${share(({ foundTokens }) => foundTokens > 0)} found, ${share(({ isListed }) => isListed)} listed.`,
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
      `\n${corpus.name}: ${corpus.lines.size} files, ${copies.length} copies, ${copies.filter(hasOtherContent).length} of them with other content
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
