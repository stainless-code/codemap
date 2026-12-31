#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { Claims } from "./sweep-claims";
import {
  editProject,
  oddQuestions,
  SCRIPT,
  questionsAbout,
  readProject,
} from "./sweep-questions";
import type { Question } from "./sweep-questions";
import { STRANGE } from "./sweep-strange";
import { TINY } from "./sweep-tiny";

const MADE = { ...STRANGE, ...TINY };

const USAGE = `usage: bun rust/tasks/sweep.ts <project>... [--out <folder>] [--seed <number>] [--only-twice]

Asks codemap hundreds of questions about projects that it doesn't know, one
project after the other: every recipe, random names and files, from a folder
inside, and all of it again after an edit. It reports each crash, each question
over 2 s, more than 2 GB of memory, an updated index that differs from a new
one, each "nobody uses it" that the text of the code contradicts, each question
that updates the index although nothing changed since the one before, and each
recipe that gives an error.
--only-twice asks one question twice, before and after an edit, and nothing else.

A project is a folder, a repository on GitHub such as sindresorhus/ky, or one of
the made ones: ${Object.keys(MADE).join(", ")}.
"made" stands for all of them, "tiny" for those with up to five files. A
repository is cloned and deleted afterwards. A folder is copied, and never
changed. Nothing of a project is run, and its own settings of codemap are left
out, because they can be code. Only a made one keeps them.

Exit code 1 if something was found. <folder>/<project>.json has every call.`;

const PROGRAM = resolve(
  process.env["CODEMAP_PROGRAM"] ??
    join(import.meta.dir, "../target/fast/codemap"),
);
const SECONDS = 2;
const MEMORY = 2 * 1024 ** 3;
const PATIENCE = 120_000;
/** How long random edits are tried in each project. */
const EDITS = process.env["EDITS"] ?? "20";
const SHOWN = Number(process.env["SHOWN"] ?? 4);

/** Before these rounds the files changed. */
const CHANGED = ["first index", "after an edit"];

interface Options {
  out: string;
  seed: number;
  onlyTwice: boolean;
}

interface Answer {
  code: number | string;
  out: string;
  err: string;
  /** What it says about an index run that it started by itself. */
  indexed: string | undefined;
  /** In seconds, on the clock and on all processors together. */
  took: number;
  worked: number;
  memory: number;
}

interface Call extends Question {
  round: string;
  /** The files changed since the question before. */
  isAfterChange: boolean;
  is: Answer;
}

const withoutGit = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
);

async function askOnce(root: string, question: Question): Promise<Answer> {
  const start = performance.now();
  const child = Bun.spawn([PROGRAM, ...question.args], {
    cwd: join(root, question.folder),
    env: withoutGit,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: PATIENCE,
    killSignal: "SIGKILL",
  });
  const [out, err] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  const usage = child.resourceUsage();
  return {
    code: child.signalCode ?? child.exitCode ?? "none",
    out,
    err,
    indexed: /^Auto-indexed .*/m.exec(err)?.[0],
    took: (performance.now() - start) / 1000,
    worked: Number(usage?.cpuTime.total ?? 0) / 1e6,
    memory: usage?.maxRSS ?? 0,
  };
}

/** A busy machine makes everything slow, so what looks slow is asked again. */
async function ask(root: string, question: Question): Promise<Answer> {
  let best = await askOnce(root, question);
  for (let more = 0; more < 2 && best.took > SECONDS; more++) {
    const again = await askOnce(root, question);
    if (again.took < best.took) best = { ...best, took: again.took };
  }
  return best;
}

async function askAll(
  round: string,
  questions: readonly Question[],
  root: string,
): Promise<Call[]> {
  const calls: Call[] = [];
  for (const [at, question] of questions.entries()) {
    const isAfterChange = at === 0 && CHANGED.includes(round);
    const is = await ask(root, question);
    calls.push({ round, ...question, isAfterChange, is });
  }
  return calls;
}

const shown = ({ round, folder, args }: Call): string => {
  const words = args.map((arg) => (/[\s"'$*]/.test(arg) ? `'${arg}'` : arg));
  const place = folder === "." ? "" : ` (in ${folder})`;
  return `${round}: codemap ${words.join(" ")}${place}`;
};

function problemsOf(call: Call): [kind: string, text: string][] {
  const { isAfterChange, is } = call;
  const found: [string, string][] = [];
  const crashed =
    typeof is.code === "string" || is.code > 2 || is.err.includes("panicked");
  if (crashed) {
    found.push(["crash", `exit ${is.code}: ${is.err.slice(-600)}`]);
  }
  // Each recipe is asked with what it needs, so it has no reason to refuse.
  const isOfRecipe = call.args[0] === "apply" || call.args.includes("--recipe");
  // A comma in a value, as in `target=src/{a,b}.ts`, begins another parameter.
  const isSplit = call.args.some((arg) => arg.includes(","));
  if (!crashed && isOfRecipe && !isSplit && is.out.startsWith('{"error"')) {
    found.push(["a recipe fails", is.out.slice(0, 600)]);
  }
  if (!isAfterChange && is.indexed !== undefined) {
    found.push(["indexes again", is.indexed]);
  }
  if (is.took > SECONDS) {
    const times = `${is.took.toFixed(1)} s, ${is.worked.toFixed(1)} s of processor time`;
    found.push(["slow", times]);
  }
  if (is.memory > MEMORY) {
    found.push(["memory", `${(is.memory / 1024 ** 3).toFixed(1)} GB`]);
  }
  return found;
}

function run(command: string, args: string[], cwd?: string) {
  const env = { ...withoutGit, GIT_LFS_SKIP_SMUDGE: "1" };
  const options = { cwd, env, encoding: "utf8", maxBuffer: 1 << 30 } as const;
  return spawnSync(command, args, options);
}

/** Puts the project into the folder. Gives why, if that doesn't work. */
function fetchProject(name: string, folder: string): string | undefined {
  const make = MADE[name];
  if (make !== undefined) {
    mkdirSync(folder);
    make(folder);
    return undefined;
  }
  if (existsSync(name)) {
    copy(resolve(name), folder);
    return undefined;
  }
  const url = `https://github.com/${name}`;
  const args = ["clone", "-q", "--depth", "50", url, folder];
  const { status, stderr } = run("git", args);
  return status === 0 ? undefined : stderr;
}

function copy(from: string, to: string): void {
  // On APFS a clone takes no room.
  const flags = process.platform === "darwin" ? "-cR" : "-R";
  const { status, stderr } = run("cp", [flags, from, to]);
  // Whoever may not read a file can't copy it either.
  if (status !== 0 && !existsSync(to)) throw new Error(stderr);
}

function deleteSettings(root: string): void {
  for (const name of [".codemap", ".agents"]) {
    rmSync(join(root, name), { recursive: true, force: true });
  }
}

/** The smallest question that brings the index up to date. */
const askAmount = (): Question => ({
  folder: ".",
  args: ["query", "--json", "SELECT count(*) AS files FROM files"],
});

async function sweep(
  name: string,
  { out, seed, onlyTwice }: Options,
): Promise<number> {
  const place = realpathSync(mkdtempSync(join(tmpdir(), "codemap-sweep-")));
  const problems: { kind: string; call: string; text: string }[] = [];
  const calls: Call[] = [];
  try {
    const root = join(place, "project");
    const failure = fetchProject(name, root);
    if (failure !== undefined) {
      console.log(`\n${name}: not fetched, ${failure.trim()}`);
      return 1;
    }
    if (!(name in MADE)) deleteSettings(root);
    const first = { folder: ".", args: [] };
    calls.push(...(await askAll("first index", [first], root)));

    const project = readProject(join(root, ".codemap/index.db"));
    const questions = onlyTwice
      ? [askAmount(), askAmount()]
      : questionsAbout(project, root, seed);
    if (!onlyTwice && name in MADE) {
      calls.push(...(await askAll("odd", oddQuestions(), root)));
    }
    calls.push(...(await askAll("asked", questions, root)));

    if (!onlyTwice && project.files.length > 0) {
      const claims = new Claims(root, seed, (...args) =>
        JSON.parse(run(PROGRAM, args, root).stdout),
      );
      const wrong = claims.findWrong();
      for (const text of wrong) {
        problems.push({ kind: "wrong claim", call: "asked", text });
      }
    }
    const edits = editProject(project, root, seed);
    if (edits.length > 0) {
      calls.push(...(await askAll("after an edit", questions, root)));
    }
    const isScriptLeft = [...project.files, ...edits].some(
      (path) => SCRIPT.test(path) && existsSync(join(root, path)),
    );
    const isWithoutGit = !existsSync(join(root, ".git"));
    if (
      !onlyTwice &&
      edits.length > 0 &&
      isScriptLeft &&
      (isWithoutGit || run("git", ["status"], root).status === 0)
    ) {
      rmSync(join(root, ".codemap"), { recursive: true, force: true });
      const updates = join(import.meta.dir, "updates.ts");
      const args = [updates, root, String(seed), EDITS, PROGRAM];
      const { status, stdout, stderr } = run("bun", args);
      if (status !== 0) {
        const text = (stdout + stderr).trim().slice(0, 4000);
        problems.push({ kind: "update", call: "random edits", text });
      }
    }
    for (const call of calls) {
      for (const [kind, text] of problemsOf(call)) {
        problems.push({ kind, call: shown(call), text });
      }
    }
    const { is } = calls[0]!;
    const files = `${project.files.length} files`;
    const times = `${is.took.toFixed(1)} s, ${(is.memory / 1024 ** 2).toFixed(0)} MB`;
    const slowest = calls
      .slice(1)
      .toSorted((a, b) => b.is.worked - a.is.worked)[0];
    console.log(`\n${name}: ${files}, first index ${times}`);
    console.log(
      `  ${calls.length} calls, the most work: ${slowest?.is.worked.toFixed(2)} s, ${slowest && shown(slowest)}`,
    );
    for (const [kind, some] of Map.groupBy(problems, (one) => one.kind)) {
      console.log(`  ${kind}: ${some.length}`);
      for (const { call, text } of some.slice(0, SHOWN)) {
        console.log(`    ${call}\n      ${text}`);
      }
    }
  } finally {
    const file = `${name.replaceAll(/[^\w.-]+/g, "_").slice(-80)}.json`;
    const all = { name, problems, calls };
    writeFileSync(join(out, file), JSON.stringify(all, null, 1));
    // One of the made projects has a folder that nobody may open.
    run("chmod", ["-R", "u+rwX", place]);
    rmSync(place, { recursive: true, force: true });
  }
  return problems.length;
}

const args = process.argv.slice(2);
const names: string[] = [];
const options: Options = {
  out: join(tmpdir(), "codemap-sweep"),
  seed: 1,
  onlyTwice: false,
};
while (args.length > 0) {
  const arg = args.shift()!;
  if (arg === "--out") options.out = resolve(args.shift()!);
  else if (arg === "--seed") options.seed = Number(args.shift());
  else if (arg === "--only-twice") options.onlyTwice = true;
  else if (arg === "made") names.push(...Object.keys(MADE));
  else if (arg === "tiny") names.push(...Object.keys(TINY));
  else names.push(arg);
}
if (names.length === 0 || names.some((name) => name.startsWith("-"))) {
  console.error(USAGE);
  process.exit(2);
}
mkdirSync(options.out, { recursive: true });
let found = 0;
for (const name of names) found += await sweep(name, options);
console.log(
  `\n${names.length} projects, ${found} findings, see ${options.out}`,
);
process.exit(found > 0 ? 1 : 0);
