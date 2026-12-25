#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { hasOtherContent } from "../src/copies/compare";
import { findCopies } from "../src/copies/find-copies";
import { groupCopies } from "../src/copies/group-copies";
import {
  folderOf,
  isListed,
  isTest,
  LONG_FROM_TOKENS,
  readCorpus,
  REPOSITORIES,
} from "./copies/corpus";
import type { Corpus } from "./copies/corpus";
import {
  findingsAt,
  LABELS,
  printCode,
  readLabels,
  READERS,
  sampleOf,
  writeLabels,
} from "./copies/labels";
import type { Label } from "./copies/labels";
import { CHANGED_TEXTS, KINDS, plantCopies } from "./copies/planted";
import type { PlantedCopy } from "./copies/planted";
import { measureSpeed } from "./copies/speed";
import { statementsOf } from "./copies/statements";
import { checkUnchanged } from "./copies/unchanged";
import { countWrongUpdates } from "./copies/updates";

const MAX_UPDATE_MS = 50;
const UPDATES = 100;
const CHECKER = join(import.meta.dirname, "check-copies.ts");
const SETS = ["tuning", "held-out", "fresh"] as const;

const USAGE = `usage: bun scripts/measure-copies.ts <command> [<repository or set>...]

Repositories: ${Object.keys(REPOSITORIES).join(", ")}
Sets: ${SETS.join(", ")}. Without one, all repositories.

  labels      how many labelled findings are copies, and how many of them are listed
  sample      add a random sample of findings to ${LABELS}
  sheet       print the code of the labelled findings, without label and reason
  planted     hide changed copies in the code and count which are found and listed
  unchanged   rename, move and reformat code and count places before and after
  check       let check-copies.ts confirm every statement about the findings
  groups      entries of the list, their places and the ten largest
  updates     change files at random and compare the groups with a fresh start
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
  const rows = repositories.flatMap((name) =>
    (["code", "test"] as const).flatMap((kind) =>
      [true, false].map((isListed) => {
        const some = labels.filter(
          (label) =>
            label.repository === name &&
            label.kind === kind &&
            label.isListed === isListed,
        );
        const copiesFor = (reader: (typeof READERS)[number]): string => {
          const answers = some.map((label) => label[reader]);
          const read = answers.filter((answer) => answer !== "?").length;
          const copies = answers.filter((answer) => answer === "yes").length;
          return read === 0 ? "–" : `${copies} of ${read}`;
        };
        const place = [REPOSITORIES[name]!.set, name, kind];
        return [
          ...place,
          isListed ? "yes" : "no",
          String(some.length),
          ...READERS.map(copiesFor),
        ];
      }),
    ),
  );
  printTable(
    ["Set", "Repository", "Kind", "Listed", "Findings", ...READERS],
    rows.filter((row) => row[4] !== "0"),
  );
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
    const measured = measureSpeed(corpus);
    const { copies, groups, findMs, groupMs, changed } = measured;
    const times = changed
      .map(({ copiesMs }) => copiesMs)
      .toSorted((x, y) => x - y);
    const at = (share: number): string =>
      milliseconds(times[Math.floor(share * (times.length - 1))]!);
    console.log(
      `\n${corpus.name}: ${corpus.lines.size} files, ${copies.length} pairs, ${copies.filter(hasOtherContent).length} of them with other content, ${groups.length} groups in the list
parse ${milliseconds(corpus.parseMs)}, write the lines ${milliseconds(corpus.walkMs)}, compare all ${milliseconds(findMs)}, group ${milliseconds(groupMs)}
memory before ${megabytes(corpus.memoryBytes)}, after ${megabytes(measured.memoryAfterBytes)}; index ${megabytes(measured.indexBytes)}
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

function showGroups(corpora: Iterable<Corpus>): void {
  for (const corpus of corpora) {
    const groups = groupCopies(
      findCopies(corpus.lines),
      (file) => corpus.lines.get(file)!,
      isListed,
    );
    const rows = (["code", "test"] as const).map((kind) => {
      const ofKind = groups.filter(
        ({ reference }) => isTest(reference.file) === (kind === "test"),
      );
      const places = ofKind.map((group) => group.places.length + 1);
      return [
        kind,
        String(ofKind.length),
        String(places.reduce((sum, count) => sum + count, 0)),
        String(Math.max(0, ...places)),
      ];
    });
    console.log(`\n${corpus.name}`);
    printTable(["Kind", "Entries", "Places", "Most places"], rows);
    const code = groups.filter(({ reference }) => !isTest(reference.file));
    const mostPlacesFirst = code.toSorted(
      (x, y) =>
        y.places.length - x.places.length ||
        y.reference.size - x.reference.size,
    );
    for (const { reference, places } of mostPlacesFirst.slice(0, 10)) {
      const { file, startLine, endLine, size } = reference;
      console.log(
        `- ${file}:${startLine}-${endLine} (${size} tokens) and ${places.length} other places`,
      );
    }
  }
}

function checkWithUpdates(corpora: Iterable<Corpus>): void {
  for (const corpus of corpora) {
    const wrong = countWrongUpdates(corpus, UPDATES);
    console.log(
      `${corpus.name}: ${UPDATES} updates, ${wrong} not the same as from scratch`,
    );
  }
}

function checkStatements(corpora: Iterable<Corpus>): void {
  for (const corpus of corpora) {
    const path = join(tmpdir(), `codemap-copies-${corpus.name}.jsonl`);
    writeFileSync(path, [...statementsOf(corpus)].join("\n"));
    spawnSync(process.execPath, [CHECKER, folderOf(corpus.name), path], {
      stdio: "inherit",
    });
  }
}

const COMMANDS: Record<string, (corpora: Iterable<Corpus>) => void> = {
  sample: addSample,
  sheet: printSheet,
  planted: showPlanted,
  unchanged: showUnchanged,
  speed: showSpeed,
  check: checkStatements,
  groups: showGroups,
  updates: checkWithUpdates,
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
