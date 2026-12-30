#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { listGitFiles } from "../../src/application/git-tree";
import { searchFiles } from "../../src/application/text-search";
import type { SearchRequest } from "../../src/application/text-search";
import { formatSearchResult } from "../../src/application/text-search-format";
import { resolveCodemapConfig } from "../../src/config";
import { createRandom, pick } from "./random";
import type { Random } from "./random";

const USAGE = `usage: bun rust/tasks/compare-search.ts <folder> <state folder> <first seed> <count>

Searches for texts that are in the project, with random options, in both
versions, and compares the answers as text and as JSON. The state folder holds
the index of the project. First run \`just fast\`. Exit code 1 if one differs.`;

const PROGRAM =
  process.env["CODEMAP_PROGRAM"] ??
  join(import.meta.dir, "../target/fast/codemap");
const SHOWN = Number(process.env["SHOWN"] ?? 5);

const [folder, stateDir, firstSeed, count] = process.argv.slice(2);
if (!folder || !stateDir || !firstSeed || !count) {
  console.error(USAGE);
  process.exit(2);
}
const root = resolve(folder);
const state = resolve(stateDir);
const config = resolveCodemapConfig(root, undefined, { stateDir: state });
const files = [...listGitFiles({ root, excludeDirNames: new Set() })!].sort();

function someText(random: Random): string {
  for (;;) {
    let text: string;
    try {
      text = readFileSync(join(root, pick(random, files)), "utf8");
    } catch {
      continue;
    }
    const lines = text.split("\n").filter((line) => line.trim() !== "");
    if (text.includes("\0") || lines.length === 0) continue;
    const line = pick(random, lines).trim();
    const words = line.match(/[\p{L}\p{N}_$]+/gu) ?? [line];
    if (random(3) > 0) return pick(random, words);
    const start = random(line.length);
    const part = line.slice(start, start + 1 + random(20)).toWellFormed();
    if (part.trim() !== "" && !part.startsWith("-")) return part;
  }
}

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

const EXPRESSIONS: ((text: string, other: string) => string)[] = [
  (text) => `\\b${escaped(text)}\\b`,
  (text) => `^\\s*${escaped(text)}`,
  (text) => `${escaped(text)}\\W*$`,
  (text) => `${escaped(text.slice(0, 4))}\\w+`,
  (text) => `\\w+${escaped(text.slice(-4))}`,
  (text, other) => `${escaped(text)}|${escaped(other)}`,
  (text) => `(?<!\\w)${escaped(text)}(?=\\()`,
  (text) => `(${escaped(text.slice(0, 3))}\\w*).*\\1`,
  (text) => `[${text.replace(/[^\p{L}\p{N}]/gu, "") || "a"}]{4,}`,
  (text) => `${escaped(text)}(?!.*;)`,
  () => "\\p{Lu}{5,}",
  () => "(\\w)\\1\\1\\1",
  () => "[^\\x00-\\x7F]",
  () => "^$",
  () => "(['\"`])[^'\"`]*?\\1\\s*:",
];

const folderOf = (path: string) => path.split("/").slice(0, -1).join("/");
const PLACES: ((path: string) => string)[] = [
  folderOf,
  (path) => path.split("/")[0]!,
  (path) => path,
  (path) => `*.${path.split(".").at(-1)}`,
  (path) => `${path.split("/")[0]}/**/*.{ts,tsx}`,
  (path) => `**/${path.split("/").at(-1)}`,
];

function someRequest(random: Random): SearchRequest {
  const isRegex = random(3) === 0;
  const texts = Array.from({ length: random(8) === 0 ? 2 : 1 }, () =>
    isRegex
      ? pick(random, EXPRESSIONS)(someText(random), someText(random))
      : someText(random),
  );
  const maybe = <T>(oneIn: number, value: () => T) =>
    random(oneIn) === 0 ? value() : undefined;
  return {
    texts,
    regex: isRegex || undefined,
    ignoreCase: maybe(3, () => true),
    wholeWord: maybe(4, () => true),
    inPath: maybe(4, () => pick(random, PLACES)(pick(random, files)) || "."),
    only: maybe(5, () => pick(random, ["code", "tests", "other"] as const)),
    context: maybe(5, () => random(4)),
    limit: maybe(4, () => pick(random, [-1, 0, 1, 7, 100])),
  };
}

function toArguments(request: SearchRequest): string[] {
  const { texts, regex, ignoreCase, wholeWord, inPath, only, context, limit } =
    request;
  return [
    "search",
    ...(regex ? ["--regex"] : []),
    ...(ignoreCase ? ["-i"] : []),
    ...(wholeWord ? ["-w"] : []),
    ...(inPath === undefined ? [] : [`--in=${inPath}`]),
    ...(only === undefined ? [] : ["--only", only]),
    ...(context === undefined ? [] : ["-C", String(context)]),
    ...(limit === undefined ? [] : ["--limit", String(limit)]),
    "--",
    ...texts,
  ];
}

function askRust(args: string[]): string {
  const { stdout, stderr } = spawnSync(
    PROGRAM,
    ["--root", root, "--state-dir", state, ...args],
    { cwd: root, encoding: "utf8", maxBuffer: 2 ** 31 },
  );
  return (stdout || stderr).replace(/\n$/, "");
}

let different = 0;
const took = { typescript: 0, rust: 0 };
for (let i = 0; i < Number(count); i++) {
  const seed = Number(firstSeed) + i;
  const request = someRequest(createRandom(seed));
  const args = toArguments(request);
  let should: string[];
  const start = performance.now();
  try {
    const answer = searchFiles(config, request);
    const text = formatSearchResult(answer, request).toWellFormed();
    should = [JSON.stringify(answer), text];
  } catch (error) {
    should = [`codemap search: ${(error as Error).message}`];
  }
  const between = performance.now();
  const is = [
    ...(should.length === 2
      ? [askRust(["search", "--json", ...args.slice(1)])]
      : []),
    askRust(args),
  ];
  took.typescript += between - start;
  took.rust += (performance.now() - between) / is.length;
  if (should.every((text, index) => text === is[index])) continue;
  if (different++ >= SHOWN) continue;
  console.log(`seed ${seed}: codemap ${args.join(" ")}`);
  for (const [index, text] of should.entries()) {
    const [left, right] = [text, is[index] ?? ""].map((one) =>
      index === 0 && should.length === 2
        ? one.split(/(?<=[,{])/)
        : one.split("\n"),
    ) as [string[], string[]];
    const at = left.findIndex((line, place) => line !== right[place]);
    if (at === -1 && left.length === right.length) continue;
    const place = at === -1 ? left.length : at;
    console.log(`  - ${left.slice(place, place + 4).join(" ")}`);
    console.log(`  + ${right.slice(place, place + 4).join(" ")}`);
  }
}
const [typescript, rust] = [took.typescript, took.rust].map((time) =>
  Math.round(time / Number(count)),
);
console.log(
  `${count} searches, ${different} differ; on average ${typescript} ms and ${rust} ms`,
);
process.exit(different > 0 ? 1 : 0);
