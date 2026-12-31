/**
 * Whether a gate with `scope: "introduced"` calls an old row new, for every
 * recipe that needs no value. For before a release.
 *
 * bun rust/tasks/old-rows.ts <program> <project> [commits back, 3] [--python]
 *
 * It works in a copy of the project. There it asks each recipe in a checkout of
 * the old commit, then runs the gates on the new one, with an edit that nobody
 * has committed: with a new base, with that base again, and after `changes`.
 * A row that the checkout has too is not new.
 */
import { spawnSync } from "node:child_process";
import {
  constants,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

type Row = Record<string, unknown>;

interface Param {
  name: string;
  required: boolean;
  no_limit?: unknown;
}

interface Gate {
  name: string;
  error?: string;
  rows?: Row[];
}

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { python: { type: "boolean", default: false } },
});
const [program = "", project = "", back = "3"] = positionals;
if (!project) throw new Error("usage: old-rows.ts <program> <project> [back]");

const folder = mkdtempSync(join(tmpdir(), "codemap-old-rows-"));
const copy = join(folder, "project");
const state = join(copy, ".codemap");
const config = join(state, "config.json");

function run(command: string, args: string[], mayFail = false): string {
  const done = spawnSync(command, args, {
    cwd: copy,
    encoding: "utf8",
    maxBuffer: 2 ** 30,
  });
  if (!mayFail && done.status !== 0) {
    throw new Error(`${command} ${args.join(" ")}: ${done.stderr}`);
  }
  return done.stdout;
}
const git = (...args: string[]): string =>
  run("git", [
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "-c",
    "commit.gpgsign=false",
    "-c",
    "core.hooksPath=/dev/null",
    ...args,
  ]).trim();
const ask = (...args: string[]): string => run(resolve(program), args, true);

/** The signals and times of a row say nothing about what it found. */
function key(row: Row): string {
  const found = Object.entries(row).filter(
    ([name]) => !/^(signal_id|evidence_hash|actions|.*_id|id)$/.test(name),
  );
  return JSON.stringify(found.sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** The files of a commit, with the gates in the settings. */
function commitWithGates(commit: string, gates: object[]): string {
  git("checkout", "-q", "--force", "--detach", commit);
  mkdirSync(state, { recursive: true });
  writeFileSync(config, JSON.stringify({ python: values.python, gates }));
  git("add", "--force", config);
  git("commit", "-q", "--no-verify", "-m", "gates");
  return git("rev-parse", "HEAD");
}

function forgetIndex(): void {
  rmSync(join(state, "index.db"), { force: true });
  rmSync(join(state, "audit-cache"), { recursive: true, force: true });
}

try {
  cpSync(resolve(project), copy, {
    recursive: true,
    verbatimSymlinks: true,
    mode: constants.COPYFILE_FICLONE,
    filter: (path) => !path.endsWith("/.codemap"),
  });
  const now = git("rev-parse", "HEAD");
  const then = git("rev-parse", `HEAD~${back}`);
  const catalog = JSON.parse(ask("recipes", "--json")) as {
    id: string;
    params?: Param[];
  }[];
  const recipes = catalog
    .filter(({ params = [] }) => !params.some((param) => param.required))
    .map(({ id, params = [] }) => ({
      id,
      unlimited: params
        .filter((param) => param.name.endsWith("limit") && "no_limit" in param)
        .map((param) => `${param.name}=${String(param.no_limit)}`),
    }));
  const gates = recipes.map(({ id }) => ({
    name: id,
    recipe: id,
    scope: "introduced",
    max: 0,
    level: "error",
  }));

  const old = commitWithGates(then, gates);
  const known = new Map<string, Set<string>>();
  forgetIndex();
  for (const { id, unlimited } of recipes) {
    const params =
      unlimited.length > 0 ? ["--params", unlimited.join(",")] : [];
    const answer = ask("query", "--recipe", id, ...params, "--json");
    const rows = JSON.parse(answer || "[]") as Row[] | { error: string };
    known.set(id, new Set(Array.isArray(rows) ? rows.map(key) : []));
  }

  commitWithGates(now, gates);
  // Below the old commit, so that this one is the merge base.
  git("reset", "-q", "--soft", old);
  git("commit", "-q", "--no-verify", "-m", "change");
  const edited = git("ls-files", "*.ts", "*.tsx", "*.js", "*.py")
    .split("\n")
    .find((path) => path !== "" && existsSync(join(copy, path)));
  if (edited) {
    const file = join(copy, edited);
    writeFileSync(file, `${readFileSync(file, "utf8")}\n`);
  }

  forgetIndex();
  let wrong = 0;
  for (const turn of ["a new base", "the same base", "after `changes`"]) {
    if (turn === "after `changes`") {
      forgetIndex();
      ask("changes", "--base", old, "--json");
    }
    const answer = JSON.parse(ask("gate", "--base", old, "--json")) as {
      gates: Gate[];
    };
    if (answer.gates.length !== recipes.length) {
      throw new Error(`${answer.gates.length} of ${recipes.length} gates ran`);
    }
    const count = (gate: Gate): number => gate.rows?.length ?? 0;
    const all = answer.gates.reduce((sum, gate) => sum + count(gate), 0);
    const refused = answer.gates.filter((gate) => gate.error).length;
    console.log(`${turn}: ${all} new rows, ${refused} gates without an answer`);
    for (const { name, rows = [] } of answer.gates) {
      const old = rows.filter((row) => known.get(name)?.has(key(row)));
      wrong += old.length;
      if (old.length > 0) {
        console.log(`  ${name}: ${old.length} aren't new, such as`, old[0]);
      }
    }
  }
  console.log(wrong === 0 ? "No old row is called new." : `Wrong: ${wrong}`);
  process.exitCode = wrong === 0 ? 0 : 1;
} finally {
  rmSync(folder, { recursive: true, force: true });
}
