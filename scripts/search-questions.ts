#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

import type { SearchResult } from "../src/application/text-search";
import { questions, repositories } from "./search-questions.json";

const USAGE = `usage: bun scripts/search-questions.ts --repositories <folder> [--build <file>]

Asks codemap search, git grep and rg the questions of search-questions.json, and
fails when codemap misses a place or lists a wrong one. Clones the pinned
repositories into the folder if they aren't there.

  --build <file>   a built dist/index.mjs (default: dist/index.mjs)`;

type Question = (typeof questions)[number] & {
  regex?: boolean;
  ignore_case?: boolean;
  whole_word?: boolean;
};

interface Answer {
  places: Set<string>;
  characters: number;
  ms: number;
}

const { values } = parseArgs({
  options: {
    repositories: { type: "string" },
    build: {
      type: "string",
      default: join(import.meta.dirname, "../dist/index.mjs"),
    },
  },
});
if (values.repositories === undefined) {
  console.error(USAGE);
  process.exit(2);
}
const folder = resolve(values.repositories);
const build = resolve(values.build);

function run(cwd: string, command: string, args: string[]) {
  const started = performance.now();
  const { status, stdout, stderr, error } = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 512 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const ms = performance.now() - started;
  // External: grep and rg end with 1 when nothing matches.
  if (error || (status !== 0 && (status !== 1 || stderr !== ""))) {
    throw error ?? new Error(`${command} ${args.join(" ")}: ${stderr}`);
  }
  return { stdout, ms };
}

function prepare(name: keyof typeof repositories): void {
  const { url, commit } = repositories[name];
  const cwd = join(folder, name);
  if (!existsSync(cwd)) {
    mkdirSync(cwd, { recursive: true });
    run(cwd, "git", ["init", "--quiet"]);
    run(cwd, "git", ["fetch", "--quiet", "--depth", "1", url, commit]);
    run(cwd, "git", ["checkout", "--quiet", commit]);
  }
  const head = run(cwd, "git", ["rev-parse", "HEAD"]).stdout.trim();
  if (head !== commit) throw new Error(`${cwd} is at ${head}, not ${commit}.`);
  run(cwd, process.execPath, [build]);
}

function askCodemap(question: Question, cwd: string): Answer {
  const args = [
    build,
    "search",
    ...(question.regex ? ["--regex"] : []),
    ...(question.ignore_case ? ["-i"] : []),
    ...(question.whole_word ? ["-w"] : []),
  ];
  const text = ["--", question.text];
  const { stdout, ms } = run(cwd, "node", [...args, ...text]);
  const all = run(cwd, "node", [...args, "--limit", "-1", "--json", ...text]);
  const { hits } = JSON.parse(all.stdout) as SearchResult;
  return {
    places: new Set(hits.map((hit) => `${hit.file_path}:${hit.line_start}`)),
    characters: stdout.length,
    ms,
  };
}

function askGrep(command: string[], question: Question, cwd: string): Answer {
  const [program = "", ...args] = command;
  if (question.ignore_case) args.push("-i");
  if (question.whole_word) args.push("-w");
  const text = ["-e", question.text];
  if (program === "rg") text.push(".");
  const { stdout, ms } = run(cwd, program, [...args, ...text]);
  const places = stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => /^(?:\.\/)?(.+?):(\d+):/.exec(line))
    .map((match) => `${match?.[1]}:${match?.[2]}`);
  return { places: new Set(places), characters: stdout.length, ms };
}

const row = (cells: (string | number)[]) => `| ${cells.join(" | ")} |`;
const cellOf = ({ places, characters, ms }: Answer) =>
  `${places.size}; ${characters.toLocaleString("en-US")}; ${Math.round(ms)}`;

for (const name of ["excalidraw", "nest"] as const) prepare(name);

console.log("Each cell: places; characters; milliseconds\n");
console.log(row(["Text", "Right", "codemap", "git grep", "rg"]));
console.log(row(["---", "---", "---", "---", "---"]));
let characters = 0;
let failures = 0;
for (const question of questions as Question[]) {
  const cwd = join(folder, question.repository);
  const codemap = askCodemap(question, cwd);
  const grep = askGrep(
    ["git", "grep", "--untracked", "-nI", question.regex ? "-P" : "-F"],
    question,
    cwd,
  );
  const rg = askGrep(
    ["rg", "-nH", "--no-heading", ...(question.regex ? [] : ["-F"])],
    question,
    cwd,
  );
  const isRight =
    grep.places.size === question.lines &&
    codemap.places.size === question.lines &&
    codemap.places.isSubsetOf(grep.places) &&
    question.key.every((place) => codemap.places.has(place));
  if (!isRight) failures++;
  if (question.lines < 10_000) characters += codemap.characters;
  console.log(
    row([
      `\`${question.text}\`${isRight ? "" : " **WRONG**"}`,
      question.lines,
      ...[codemap, grep, rg].map(cellOf),
    ]),
  );
}
console.log(
  `\n${questions.length - failures} of ${questions.length} right; ${characters.toLocaleString("en-US")} characters of codemap for the texts with fewer than 10,000 places.`,
);
if (failures > 0) process.exitCode = 1;
