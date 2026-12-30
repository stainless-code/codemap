#!/usr/bin/env bun
import { execFile, spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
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

import { judge, KINDS, numbersOf, readCodemap, whyWorse } from "./judge";
import type { KnownCase, Numbers, Score } from "./judge";

interface Project {
  url: string;
  commit: string;
  folder?: string;
}

interface Result {
  id: string;
  kind: KnownCase["kind"];
  score: Score | null;
  ms: number | null;
  error?: string;
}

interface Release {
  version: string;
  cases: Record<string, Numbers | null>;
}

const USAGE = `usage: bun run known-answers [--package <tgz|folder|version> | --program <file>]
                             [--project <name>] [--json] [--save]

  --package <what>   a packed .tgz, a folder with a built dist, or a version from
                     npm (default: this repository, after bun run build)
  --program <file>   a program that runs without Node, such as the Rust version
  --project <name>   only this project of projects.json; give it again for more
  --json             print every number, every missing and every wrong item
  --save             write the numbers to last-release.json, unless one is worse
  --accept-worse     with --save: write worse numbers too
  --timeout <s>      seconds for one question (default: 60); a clone, an install
                     or an index may take ten times as long
  --data <folder>    other cases, projects.json and last-release.json, and a
                     config.json for the projects

Ends with 1 when a case is worse than in last-release.json. The rules are in
scripts/known-answers/README.md.`;
const WORK_DIR = join(realpathSync(tmpdir()), "codemap-known-answers");
const AT_ONCE = 4;
const EXACT_VERSION = /^\d+\.\d+\.\d+(-[\w.-]+)?$/;

const { values: options } = parseArgs({
  options: {
    package: { type: "string", default: join(import.meta.dirname, "../..") },
    program: { type: "string" },
    project: { type: "string", multiple: true },
    json: { type: "boolean", default: false },
    save: { type: "boolean", default: false },
    "accept-worse": { type: "boolean", default: false },
    timeout: { type: "string", default: "60" },
    data: { type: "string", default: import.meta.dirname },
    help: { type: "boolean", short: "h", default: false },
  },
});
const QUESTION_MS = Number(options.timeout) * 1000;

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
    timeout: QUESTION_MS * 10,
    killSignal: "SIGKILL",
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
  const isInstalled = existsSync(join(folder, "package-lock.json"));
  if (isPath || !EXACT_VERSION.test(spec) || !isInstalled) {
    rmSync(folder, { recursive: true, force: true });
    mkdirSync(folder, { recursive: true });
    const what = isPath ? resolve(spec) : `@stainless-code/codemap@${spec}`;
    const npm = ["npm", "install", "--no-audit", "--no-fund"];
    const guard = Bun.which("sfw") ? ["sfw"] : [];
    run(folder, [...guard, ...npm, "--prefix", folder, what]);
  }
  return join(installed, "dist/index.mjs");
}

function codemapOf(program: string | undefined, spec: string) {
  if (program !== undefined) {
    const start = [resolve(program)];
    const { stdout, error } = spawnSync(start[0]!, ["--version"], {
      encoding: "utf8",
    });
    if (error) fail(`${program}: ${error.message}`);
    return { start, version: stdout.trim() };
  }
  const entry = entryOf(spec);
  if (!existsSync(entry)) fail(`No ${entry}. Run bun run build first.`);
  const { version } = readJson<Release>(join(entry, "../../package.json"));
  return { start: ["node", entry], version };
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
  const { stdout, stderr, killed } = await promisify(execFile)(
    codemap[0]!,
    [...codemap.slice(1), ...command],
    { maxBuffer: Infinity, timeout: QUESTION_MS, killSignal: "SIGKILL" },
  ).then(
    (output) => ({ ...output, killed: false }),
    (error) => error as { stdout: string; stderr: string; killed: boolean },
  );
  const asked = { id, kind: known.kind, ms: performance.now() - started };
  if (killed) {
    const error = `stopped after ${options.timeout} s`;
    return { ...asked, score: null, error };
  }
  try {
    return { ...asked, score: judge(known, readCodemap(stdout, known.unit)) };
  } catch {
    return { ...asked, score: null, error: (stdout || stderr).slice(0, 300) };
  }
}

async function askProject(
  start: string[],
  name: string,
  project: Project,
  cases: [string, KnownCase][],
): Promise<{ indexMs: number | null; results: Result[] }> {
  try {
    const root = checkOut(name, project);
    const config = join(options.data, "config.json");
    const codemap = [...start, "--root", root];
    if (existsSync(config)) codemap.push("--config", resolve(config));
    const started = performance.now();
    run(root, codemap);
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
    const results = cases.map(([id, { kind }]) => ({ id, kind, ...none }));
    return { indexMs: null, results };
  }
}

const isRight = ({ score }: Result) =>
  score !== null &&
  score.warned.length + score.silent.length + score.wrong.length === 0;

function total(numbers: number[]): number | null {
  return numbers.length === 0 ? null : numbers.reduce((a, b) => a + b);
}

const seconds = (ms: number | null) => ms && Math.round(ms / 100) / 10;

function rowOf(kind: string, results: Result[]) {
  const answered = results.flatMap(({ score }) => score ?? []).map(numbersOf);
  const sum = (key: keyof Numbers) => total(answered.map((n) => n[key]));
  return {
    kind,
    cases: results.length,
    "all right": results.filter(isRight).length,
    "no answer": results.length - answered.length,
    "right items": sum("right"),
    "missing, warned": sum("warned"),
    "missing, SILENT": sum("silent"),
    "wrong items": sum("wrong"),
    "questions s": seconds(total(results.flatMap(({ ms }) => ms ?? []))),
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
  if (options.help) return console.log(USAGE);
  if (!(QUESTION_MS > 0)) fail("--timeout needs a number of seconds.");
  const projects = readJson<Record<string, Project>>(
    join(options.data, "projects.json"),
  );
  const choice = Object.keys(projects).join(", ");
  const names = options.project ?? Object.keys(projects);
  const unknown = names.find((name) => !projects[name]);
  if (unknown) fail(`No ${unknown}, only ${choice}.`);
  if (options.save && options.project) fail("--save needs all projects.");

  const folder = join(options.data, "cases");
  const cases = readdirSync(folder).map((file): [string, KnownCase] => [
    basename(file, ".json"),
    readJson(join(folder, file)),
  ]);
  const lost = cases.find(([, { project }]) => !projects[project]);
  if (lost) fail(`${lost[0]}: no project ${lost[1].project}, only ${choice}.`);
  const lastFile = join(options.data, "last-release.json");
  if (!options.save && !existsSync(lastFile)) {
    fail(`No ${lastFile} to compare with. Write it with --save.`);
  }

  for (const name of ["", "packages", "projects"]) {
    const path = join(WORK_DIR, name);
    mkdirSync(path, { recursive: true, mode: 0o700 });
    const folder = lstatSync(path);
    if (!folder.isDirectory() || folder.uid !== (process.getuid?.() ?? 0)) {
      fail(`${path} isn't a folder of yours. Look at it and remove it.`);
    }
  }
  const { start, version } = codemapOf(options.program, options.package);

  const timed = [];
  const all: Result[] = [];
  for (const name of names) {
    const own = cases.filter(([, { project }]) => project === name);
    console.error(`${name}: ${own.length} cases`);
    const asked = await askProject(start, name, projects[name]!, own);
    timed.push({ project: name, "index s": seconds(asked.indexMs) });
    all.push(...asked.results);
  }

  const now: Release["cases"] = Object.fromEntries(
    all.map(({ id, score }) => [id, score && numbersOf(score)]),
  );
  const last = existsSync(lastFile) ? readJson<Release>(lastFile) : undefined;
  const worse = Object.entries(now).flatMap(([id, numbers]) => {
    const why = whyWorse(last?.cases[id] ?? null, numbers);
    return why ? [{ id, why }] : [];
  });
  const isSaved =
    options.save && (worse.length === 0 || options["accept-worse"]);
  if (isSaved) {
    const release: Release = { version, cases: now };
    writeFileSync(lastFile, `${JSON.stringify(release, null, 2)}\n`);
  } else if (worse.length > 0) {
    process.exitCode = 1;
    if (options.save) {
      console.error("Not saved. --accept-worse saves worse numbers too.");
    }
  }

  const rows = KINDS.map((kind) =>
    rowOf(
      kind,
      all.filter((result) => result.kind === kind),
    ),
  ).filter(({ cases: count }) => count > 0);
  rows.push(rowOf("total", all));
  if (options.json) {
    const report = { version, kinds: rows, projects: timed, cases: all, worse };
    return console.log(JSON.stringify(report, null, 2));
  }
  console.table(rows);
  console.table(timed);
  for (const result of all) if (!isRight(result)) console.log(explain(result));
  for (const { id, why } of worse) {
    console.log(`WORSE than ${last?.version}: ${id}: ${why}`);
  }
}

await main();
