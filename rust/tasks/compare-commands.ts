#!/usr/bin/env bun
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";

import { createRandom, pick } from "./random";
import type { Random } from "./random";

const USAGE = `usage: bun rust/tasks/compare-commands.ts <command> <folder> <state folder> <state folder of TypeScript> <first seed> <count>

Runs a command with random questions about the project in both versions, and
compares what they print and their exit codes. Commands: context, show. Each version has
its own index, so make both first. Exit code 1 if an answer differs.`;

const PROGRAM =
  process.env["CODEMAP_PROGRAM"] ??
  join(import.meta.dir, "../target/fast/codemap");
const TYPESCRIPT = join(import.meta.dir, "../../src/index.ts");
const SHOWN = Number(process.env["SHOWN"] ?? 5);

const [command, folder, stateDir, typescriptDir, firstSeed, count] =
  process.argv.slice(2);

interface Symbol {
  name: string;
  kind: string;
  file_path: string;
  parent_name: string | null;
}

function readSymbols(): Symbol[] {
  using db = new Database(join(typescriptDir!, "index.db"), { readonly: true });
  return db
    .query<Symbol, []>(
      `SELECT name, kind, file_path, parent_name FROM symbols
       WHERE id % (SELECT 1 + COUNT(*) / 20000 FROM symbols) = 0
       ORDER BY file_path, line_start, name`,
    )
    .all();
}

const folderOf = (path: string) => path.split("/").slice(0, -1).join("/");

function askShow(random: Random, symbols: readonly Symbol[]): string[] {
  const { name, kind, file_path, parent_name } = pick(random, symbols);
  const other = pick(random, symbols);
  const maybe = (oneIn: number, ...args: string[]) =>
    random(oneIn) === 0 ? args : [];
  const place = pick(random, [
    file_path,
    folderOf(file_path) || ".",
    `${file_path.split("/")[0]}/`,
    other.file_path,
  ]);
  const options = [...maybe(3, "--source"), ...maybe(2, "--json")];
  if (random(3) > 0) {
    const asked = pick(random, [
      name,
      name,
      `${parent_name ?? name}.${name}`,
      `${parent_name ?? other.name}.${other.name}`,
      `${name}#x`,
      name.slice(1),
    ]);
    return [
      asked.replace(/^-+/, "") || "x",
      ...maybe(3, "--kind", pick(random, [kind, other.kind])),
      ...maybe(3, "--in", place),
      ...options,
    ];
  }
  const part = name.slice(random(name.length), name.length) || name;
  const words = [
    ...maybe(
      2,
      `name:${pick(random, [name, `${name.slice(0, 3)}%`, `%${part}`, part])}`,
    ),
    ...maybe(3, `kind:${pick(random, [kind, other.kind])}`),
    ...maybe(3, `path:${place}`),
    ...maybe(
      4,
      `in:${pick(random, [`${folderOf(file_path)}/*`, "**/*.ts", "src/**", file_path])}`,
    ),
    ...maybe(3, `"${part}"`),
    ...maybe(6, part),
    ...maybe(20, pick(random, ["text:a", "name:", "'open", "kind:a kind:b"])),
  ];
  return [
    "--query",
    words.join(" ") || name,
    ...maybe(5, "--print-sql"),
    ...options,
  ];
}

const INTENTS = [
  "which files churn often",
  "rename the auth module",
  "fix this crash",
  "delete dead code",
  "coverage for the parser",
  "implement dark mode",
  "overview",
  "xyz",
  "  ",
];

const askContext = (random: Random): string[] =>
  ["--compact", "--include-snippets", "--no-codebase-map", "--for"]
    .filter(() => random(2) === 0)
    .flatMap((option) =>
      option === "--for" ? [option, pick(random, INTENTS)] : [option],
    );

const QUESTIONS: Record<string, typeof askShow> = {
  context: askContext,
  show: askShow,
};

const ask = QUESTIONS[command ?? ""];
if (!ask || !count) {
  console.error(USAGE);
  process.exit(2);
}

function run(program: string[], state: string, args: string[]) {
  const [first, ...rest] = [
    ...program,
    "--root",
    resolve(folder!),
    "--state-dir",
    resolve(state),
    command!,
    ...args,
  ];
  const { stdout, stderr, status } = spawnSync(first!, rest, {
    cwd: folder!,
    encoding: "utf8",
    maxBuffer: 2 ** 31,
  });
  const withoutVersion = stdout.replace(/"cli_version":\s*"[^"]*"/, "");
  return { stdout: withoutVersion, stderr, status: String(status) };
}

const symbols = readSymbols();
let different = 0;
const took = { typescript: 0, rust: 0 };
for (let i = 0; i < Number(count); i++) {
  const seed = Number(firstSeed) + i;
  const args = ask(createRandom(seed), symbols);
  const start = performance.now();
  const should = run([process.execPath, TYPESCRIPT], typescriptDir!, args);
  const between = performance.now();
  const is = run([PROGRAM], stateDir!, args);
  took.typescript += between - start;
  took.rust += performance.now() - between;
  const parts = Object.keys(should) as (keyof typeof should)[];
  const wrong = parts.filter((part) => should[part] !== is[part]);
  if (wrong.length === 0 || different++ >= SHOWN) continue;
  console.log(`seed ${seed}: codemap ${command} ${args.join(" ")}`);
  for (const part of wrong) {
    const [left, right] = [should[part], is[part]].map((text) =>
      text.split(/\n|(?<=[,{])/),
    ) as [string[], string[]];
    const at = left.findIndex((line, place) => line !== right[place]);
    const place = at === -1 ? left.length : at;
    console.log(`  ${part}`);
    console.log(`  - ${left.slice(place, place + 4).join(" ")}`);
    console.log(`  + ${right.slice(place, place + 4).join(" ")}`);
  }
}
const [typescript, rust] = [took.typescript, took.rust].map((time) =>
  Math.round(time / Number(count)),
);
console.log(
  `${count} answers, ${different} differ; on average ${typescript} ms and ${rust} ms`,
);
process.exit(different > 0 ? 1 : 0);
