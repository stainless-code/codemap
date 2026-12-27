#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  getDefaultEnvironment,
  StdioClientTransport,
} from "@modelcontextprotocol/sdk/client/stdio.js";

import type { SearchResult } from "../src/application/text-search";
import { questions, repositories } from "./search-questions.json";

const SERENA = "serena-agent@2.1.0";
const USAGE = `usage: bun scripts/search-questions.ts --repositories <folder> [--build <file>]

Asks codemap search, git grep, rg and Serena the questions of
search-questions.json, and fails when codemap misses a place or lists a wrong
one. Clones the pinned repositories into the folder if they aren't there. Needs
rg, and uvx for ${SERENA}.

  --build <file>   a built dist/index.mjs (default: dist/index.mjs)`;
const ROUNDS = 2;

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

type Ask = (question: Question, cwd: string) => Answer | Promise<Answer>;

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
    writeFileSync(join(cwd, ".git/info/exclude"), ".serena/\n");
    run(cwd, "git", ["fetch", "--quiet", "--depth", "1", url, commit]);
    run(cwd, "git", ["checkout", "--quiet", commit]);
  }
  const head = run(cwd, "git", ["rev-parse", "HEAD"]).stdout.trim();
  if (head !== commit) throw new Error(`${cwd} is at ${head}, not ${commit}.`);
  run(cwd, process.execPath, [build]);
}

const askCodemap =
  (...limit: string[]): Ask =>
  (question, cwd) => {
    const args = [
      build,
      "search",
      ...(question.regex ? ["--regex"] : []),
      ...(question.ignore_case ? ["-i"] : []),
      ...(question.whole_word ? ["-w"] : []),
      ...limit,
    ];
    const text = ["--", question.text];
    const { stdout, ms } = run(cwd, "node", [...args, ...text]);
    const json = run(cwd, "node", [...args, "--json", ...text]).stdout;
    const { hits } = JSON.parse(json) as SearchResult;
    return {
      places: new Set(hits.map((hit) => `${hit.file_path}:${hit.line_start}`)),
      characters: stdout.length,
      ms,
    };
  };

const askGrep =
  (program: string, ...options: string[]): Ask =>
  (question, cwd) => {
    const args = [...options, "-n", "--heading"];
    if (!question.regex) args.push("-F");
    else if (program === "git") args.push("-P");
    if (question.ignore_case) args.push("-i");
    if (question.whole_word) args.push("-w");
    const { stdout, ms } = run(cwd, program, [...args, "-e", question.text]);
    const places = new Set<string>();
    let path = "";
    for (const line of stdout.split("\n")) {
      const number = /^(\d+):/.exec(line)?.[1];
      if (number === undefined) path = line;
      else places.add(`${path}:${number}`);
    }
    return { places, characters: stdout.length, ms };
  };

async function startSerena(cwd: string): Promise<Client> {
  const client = new Client({ name: "search-questions", version: "1" });
  await client.connect(
    new StdioClientTransport({
      command: "uvx",
      // prettier-ignore
      args: [
        "--from", SERENA, "serena", "start-mcp-server",
        "--project", cwd,
        "--agent-interface", "tools",
        "--enable-web-dashboard", "false",
      ],
      env: { ...getDefaultEnvironment(), SERENA_HOME: join(folder, "serena") },
      stderr: "ignore",
    }),
  );
  return client;
}

const askSerena =
  (servers: Map<string, Client>): Ask =>
  async (question, cwd) => {
    const text = question.regex ? question.text : RegExp.escape(question.text);
    const word = question.whole_word ? `\\b${text}\\b` : text;
    const started = performance.now();
    const result = await servers.get(cwd)?.callTool({
      name: "search_for_pattern",
      arguments: {
        substring_pattern: question.ignore_case ? `(?i)${word}` : word,
      },
    });
    const ms = performance.now() - started;
    if (result === undefined || result.isError) {
      throw new Error(`Serena: ${JSON.stringify(result?.content)}`);
    }
    const [content] = result.content as [{ text: string }];
    const files = JSON.parse(
      content.text.slice(content.text.indexOf("{")),
    ) as Record<string, (string | number)[]>;
    const places = Object.entries(files).flatMap(([path, lines]) =>
      lines.map((line) => {
        const fromZero =
          typeof line === "number" ? line : /^ *> *(\d+):/.exec(line)?.[1];
        return `${path}:${Number(fromZero) + 1}`;
      }),
    );
    return { places: new Set(places), characters: content.text.length, ms };
  };

const row = (cells: (string | number)[]) => `| ${cells.join(" | ")} |`;
const count = (value: number) => value.toLocaleString("en-US");
const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);

for (const name of ["excalidraw", "nest"] as const) prepare(name);
const cwds = Object.keys(repositories).map((name) => join(folder, name));
const servers = new Map(
  await Promise.all(
    cwds.map(async (cwd) => [cwd, await startSerena(cwd)] as const),
  ),
);

const TRUTH = "git grep --untracked";
const ALL = "codemap search --limit -1";
const tools: Record<string, Ask> = {
  "codemap search": askCodemap(),
  [ALL]: askCodemap("--limit", "-1"),
  [TRUTH]: askGrep("git", "grep", "--untracked", "-I"),
  rg: askGrep("rg"),
  "rg --hidden -g '!.git'": askGrep("rg", "--hidden", "-g", "!.git"),
  "Serena search_for_pattern": askSerena(servers),
};

const answers: Record<string, Answer>[] = [];
let failures = 0;
for (const question of questions as Question[]) {
  const cwd = join(folder, question.repository);
  const best: Record<string, Answer> = {};
  for (let round = 0; round < ROUNDS; round++) {
    for (const [name, ask] of Object.entries(tools)) {
      const answer = await ask(question, cwd);
      const ms = Math.min(answer.ms, best[name]?.ms ?? Infinity);
      best[name] = { ...answer, ms };
    }
  }
  answers.push(best);
  const right = best[TRUTH]!.places;
  const found = best[ALL]!.places;
  const isRight =
    right.size === question.lines &&
    found.size === question.lines &&
    found.isSubsetOf(right) &&
    question.key.every((place) => found.has(place));
  if (!isRight) {
    failures++;
    console.log(`WRONG: codemap search ${question.text}`);
  }
}
await Promise.all([...servers.values()].map((server) => server.close()));

const names = Object.keys(tools);
const version = (program: string) =>
  run(folder, program, ["--version"]).stdout.split("\n")[0];
console.log(`${version("git")}, ${version("rg")}, ${SERENA}\n`);
console.log("Each cell: places printed; characters; milliseconds\n");
console.log(row(["Text", "Right", ...names]));
console.log(row(["---", "---", ...names.map(() => "---")]));
questions.forEach(({ text, lines }, index) => {
  const cells = names.map((name) => {
    const { places, characters, ms } = answers[index]![name]!;
    return `${count(places.size)}; ${count(characters)}; ${Math.round(ms)}`;
  });
  console.log(row([`\`${text}\``, count(lines), ...cells]));
});

const few = answers.filter((answer) => answer[TRUTH]!.places.size < 10_000);
const total = sum(few.map((answer) => answer[TRUTH]!.places.size));
console.log(`\nThe ${few.length} texts with fewer than 10,000 places:\n`);
console.log(
  row(["Tool", `Right of ${total}`, "Wrong", "Characters", "Median ms"]),
);
console.log(row(["---", "---", "---", "---", "---"]));
for (const name of names) {
  const pairs = few.map((answer) => [answer[name]!, answer[TRUTH]!] as const);
  const right = pairs.map(([a, b]) => a.places.intersection(b.places).size);
  const wrong = pairs.map(([a, b]) => a.places.difference(b.places).size);
  const ms = pairs.map(([a]) => a.ms).sort((a, b) => a - b);
  console.log(
    row([
      `\`${name}\``,
      sum(right),
      sum(wrong),
      count(sum(pairs.map(([a]) => a.characters))),
      Math.round(ms[Math.floor(ms.length / 2)]!),
    ]),
  );
}
if (failures > 0) process.exitCode = 1;
