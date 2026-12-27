#!/usr/bin/env bun
import { execFile, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parseArgs, promisify } from "node:util";

import { judge, numbersOf, readCodemap, whyWorse } from "./judge";
import type { KnownCase, Numbers, Score } from "./judge";

interface Project {
  url: string;
  commit: string;
  folder?: string;
}

interface Result {
  id: string;
  score: Score | null;
  ms: number | null;
  error?: string;
}

interface Release {
  version: string;
  cases: Record<string, Numbers | null>;
}

const USAGE = `usage: bun run known-answers [--package <tgz|folder|version>] [--project <name>] [--json] [--save]

  --package <what>   a packed .tgz, a folder with a built dist, or a version from
                     npm (default: this repository, after bun run build)
  --project <name>   only this project of projects.json; give it again for more
  --json             print every number, every missing and every wrong item
  --save             write the numbers to last-release.json
  --data <folder>    other cases, projects.json and last-release.json

Ends with 1 when a case is worse than in last-release.json. The rules are in
scripts/known-answers/README.md.`;
const WORK_DIR = join(realpathSync(tmpdir()), "codemap-known-answers");
const AT_ONCE = 4;

function fail(message: string): never {
  console.error(message);
  process.exit(2);
}

const readJson = <T>(file: string): T => JSON.parse(readFileSync(file, "utf8"));

function run(cwd: string, command: string[]): void {
  const [program, ...args] = command;
  const { status, stderr, error } = spawnSync(program!, args, {
    cwd,
    encoding: "utf8",
    maxBuffer: Infinity,
  });
  if (error) throw error;
  if (status !== 0) throw new Error(`${command.join(" ")}: ${stderr}`);
}

function entryOf(spec: string): string {
  const isPath = existsSync(spec);
  if (isPath && statSync(spec).isDirectory()) {
    return resolve(spec, "dist/index.mjs");
  }
  const folder = join(WORK_DIR, "packages", basename(spec));
  const installed = join(folder, "node_modules/@stainless-code/codemap");
  if (isPath || !existsSync(installed)) {
    rmSync(folder, { recursive: true, force: true });
    mkdirSync(folder, { recursive: true });
    const what = isPath ? resolve(spec) : `@stainless-code/codemap@${spec}`;
    const npm = ["npm", "install", "--no-audit", "--no-fund"];
    const guard = Bun.which("sfw") ? ["sfw"] : [];
    run(folder, [...guard, ...npm, "--prefix", folder, what]);
  }
  return join(installed, "dist/index.mjs");
}

function checkOut(name: string, { url, commit, folder }: Project): string {
  const root = join(WORK_DIR, "projects", name);
  const git = (...args: string[]) => run(root, ["git", ...args]);
  if (!existsSync(join(root, ".git"))) {
    mkdirSync(root, { recursive: true });
    git("init", "--quiet");
    git("remote", "add", "origin", url);
    git("config", "remote.origin.promisor", "true");
    git("config", "remote.origin.partialclonefilter", "blob:none");
    if (folder) git("sparse-checkout", "set", folder);
  }
  git("fetch", "--quiet", "--depth", "2", "origin", commit);
  git("checkout", "--quiet", "--force", "--detach", commit);
  git("clean", "--quiet", "-ffdx");
  return join(root, folder ?? "");
}

async function askCase(
  codemap: string[],
  [id, known]: [string, KnownCase],
): Promise<Result> {
  const command = known.ask.codemap ?? fail(`${id} has no codemap command.`);
  const started = performance.now();
  const { stdout, stderr } = await promisify(execFile)(
    "node",
    [...codemap, ...command],
    { maxBuffer: Infinity },
  ).catch((error) => error as { stdout: string; stderr: string });
  const ms = performance.now() - started;
  try {
    return { id, score: judge(known, readCodemap(stdout, known.unit)), ms };
  } catch {
    return { id, score: null, ms, error: (stdout || stderr).slice(0, 300) };
  }
}

async function askProject(
  entry: string,
  name: string,
  project: Project,
  cases: [string, KnownCase][],
): Promise<{ indexMs: number | null; results: Result[] }> {
  try {
    const root = checkOut(name, project);
    const codemap = [entry, "--root", root];
    const started = performance.now();
    run(root, ["node", ...codemap]);
    const indexMs = performance.now() - started;
    const results: Result[] = [];
    const waiting = cases.values();
    const worker = async () => {
      for (const next of waiting) results.push(await askCase(codemap, next));
    };
    await Promise.all(Array.from({ length: AT_ONCE }, worker));
    results.sort((a, b) => a.id.localeCompare(b.id));
    return { indexMs, results };
  } catch (error) {
    const none = { score: null, ms: null, error: String(error) };
    return { indexMs: null, results: cases.map(([id]) => ({ id, ...none })) };
  }
}

const isRight = ({ score }: Result) =>
  score !== null &&
  score.warned.length + score.silent.length + score.wrong.length === 0;

function total(numbers: number[]): number | null {
  return numbers.length === 0 ? null : numbers.reduce((a, b) => a + b);
}

function rowOf(project: string, results: Result[], indexMs: number | null) {
  const answered = results.flatMap(({ score }) => score ?? []).map(numbersOf);
  const sum = (key: keyof Numbers) => total(answered.map((n) => n[key]));
  const seconds = (ms: number | null) => ms && Math.round(ms / 100) / 10;
  return {
    project,
    cases: results.length,
    "all right": results.filter(isRight).length,
    "no answer": results.length - answered.length,
    "right items": sum("right"),
    "missing, warned": sum("warned"),
    "missing, SILENT": sum("silent"),
    "wrong items": sum("wrong"),
    "index s": seconds(indexMs),
    "all questions s": seconds(total(results.flatMap(({ ms }) => ms ?? []))),
  };
}

function explain({ id, score, error }: Result): string {
  if (score === null) return `${id}: no answer: ${error}`;
  const parts = (["silent", "warned", "wrong"] as const)
    .filter((key) => score[key].length > 0)
    .map((key) => `\n  ${key}: ${score[key].join(", ")}`);
  return `${id}: ${score.right} right${parts.join("")}`;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      package: { type: "string", default: join(import.meta.dirname, "../..") },
      project: { type: "string", multiple: true },
      json: { type: "boolean", default: false },
      save: { type: "boolean", default: false },
      data: { type: "string", default: import.meta.dirname },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help) return console.log(USAGE);
  const projects = readJson<Record<string, Project>>(
    join(values.data, "projects.json"),
  );
  const names = values.project ?? Object.keys(projects);
  const unknown = names.find((name) => !projects[name]);
  if (unknown) fail(`No ${unknown}, only ${Object.keys(projects).join(", ")}.`);
  if (values.save && values.project) fail("--save needs all projects.");

  mkdirSync(WORK_DIR, { recursive: true });
  const entry = entryOf(values.package);
  if (!existsSync(entry)) fail(`No ${entry}. Run bun run build first.`);
  const { version } = readJson<Release>(join(entry, "../../package.json"));
  const folder = join(values.data, "cases");
  const cases = readdirSync(folder).map((file): [string, KnownCase] => [
    basename(file, ".json"),
    readJson(join(folder, file)),
  ]);

  const rows = [];
  const all: Result[] = [];
  for (const name of names) {
    const own = cases.filter(([, { project }]) => project === name);
    console.error(`${name}: ${own.length} cases`);
    const asked = await askProject(entry, name, projects[name]!, own);
    rows.push(rowOf(name, asked.results, asked.indexMs));
    all.push(...asked.results);
  }

  const now: Release["cases"] = Object.fromEntries(
    all.map(({ id, score }) => [id, score && numbersOf(score)]),
  );
  const lastFile = join(values.data, "last-release.json");
  if (values.save) {
    const release: Release = { version, cases: now };
    writeFileSync(lastFile, `${JSON.stringify(release, null, 2)}\n`);
  }
  const last = readJson<Release>(lastFile);
  const worse = Object.entries(now).flatMap(([id, numbers]) => {
    const why = whyWorse(last.cases[id] ?? null, numbers);
    return why ? [{ id, why }] : [];
  });
  if (worse.length > 0) process.exitCode = 1;
  if (values.json) {
    const report = { version, projects: rows, cases: all, worse };
    return console.log(JSON.stringify(report, null, 2));
  }
  console.table(rows);
  for (const result of all) if (!isRight(result)) console.log(explain(result));
  for (const { id, why } of worse) {
    console.log(`WORSE than ${last.version}: ${id}: ${why}`);
  }
}

await main();
