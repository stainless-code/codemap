// Asks both versions the same random questions about one index, and compares
// the answers. Those of `impact` also as text.
//
//   bun tasks/compare-impact.ts <folder with index.db> <project> [count] [seed] [command]
//
// With `TIME=1`, it compares the times instead, without starting and opening:
//   cargo build --profile fast -p codemap_impact --example time
import { execFileSync, spawn } from "node:child_process";
import { resolve } from "node:path";

import {
  executeAffectedTests,
  summarizeAffected,
} from "../../src/application/affected-engine";
import { findImpact } from "../../src/application/impact-answer";
import type { FindImpactOpts } from "../../src/application/impact-answer";
import { formatImpact } from "../../src/application/impact-text";
import {
  composeExploreResult,
  composeTraceResult,
  executeCallPath,
  readTraceNames,
} from "../../src/application/trace-engine";
import { bootstrapCodemap } from "../../src/cli/bootstrap-codemap";
import { openReadonlyDb } from "../../src/db";

const [stateDir, project, count = "60", seed = "1", command = "impact"] =
  process.argv.slice(2);
const program = resolve(
  process.env["CODEMAP_PROGRAM"] ??
    resolve(import.meta.dirname, "../target/fast/codemap"),
);
const root = resolve(project!);
await bootstrapCodemap({
  root,
  configFile: undefined,
  stateDir: resolve(stateDir!),
  readOnly: true,
});
const db = openReadonlyDb();

let state = Number(seed);
/** From 0 to below `below`, the same for the same seed. */
function random(below: number): number {
  state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
  return Math.floor((state / 2_147_483_648) * below);
}
const oneOf = <T>(items: readonly T[]): T => items[random(items.length)]!;

interface Definition {
  name: string;
  parent_name: string | null;
  file_path: string;
}
const read = (condition: string): Definition[] =>
  db
    .query<Definition>(
      `SELECT DISTINCT name, parent_name, file_path FROM symbols WHERE ${condition} ORDER BY id`,
    )
    .all();
const groups = [
  read("kind = 'function' AND scope_local_id = 0"),
  read("kind = 'function' AND is_exported = 1"),
  read("kind = 'method' AND parent_name IS NOT NULL"),
  read("kind = 'method' AND parent_name IS NULL"),
  read("kind IN ('class', 'interface')"),
  read("kind IN ('property', 'getter', 'setter') AND parent_name IS NOT NULL"),
  read("kind IN ('const', 'let', 'var') AND scope_local_id = 0"),
  read("kind IN ('type', 'enum')"),
  read("kind IN ('const', 'param', 'let')"),
].filter((group) => group.length > 0);
const files = db
  .query<{ path: string }>("SELECT path FROM files ORDER BY path")
  .all();

interface Question {
  args: string[];
  /** The same for `examples/time.rs`. */
  opts: object;
  /** What the TypeScript version says, the same as text if it has one. */
  answer: () => { json: unknown; text?: string };
}

const nextCall = db.query<{ name: string }>(
  `SELECT DISTINCT s.name FROM calls c CROSS JOIN symbols s ON s.id = c.callee_symbol_id
   WHERE c.caller_name = ? ORDER BY s.name LIMIT 30`,
);

function askTrace(): Question {
  const from = oneOf(oneOf(groups.slice(0, 3))).name;
  let to = from;
  for (let step = random(5); step >= 0; step--) {
    const called = nextCall.all(to);
    if (called.length === 0) break;
    to = oneOf(called).name;
  }
  if (to === from || random(6) === 0) to = oneOf(oneOf(groups)).name;
  const args = ["trace", "--from", from, "--to", to, "--compact"];
  const via =
    random(3) === 0
      ? oneOf(["calls", "dependencies", "all"] as const)
      : undefined;
  if (via !== undefined) args.push("--via", via);
  const maxDepth = random(4) === 0 ? oneOf([1, 2, 3, 20]) : undefined;
  if (maxDepth !== undefined) args.push("--max-depth", String(maxDepth));
  const budgetChars = random(4) === 0 ? oneOf([50, 700, 30_000]) : undefined;
  if (budgetChars !== undefined) {
    args.push("--budget-chars", String(budgetChars));
  }
  return {
    args,
    opts: { from, to, via, maxDepth, budgetChars },
    answer: () => {
      const names = readTraceNames({ from, to });
      const search = { ...names, maxDepth, via, root };
      const path = executeCallPath(search);
      if (!path.ok) throw new Error(path.error);
      const found = composeTraceResult({
        ...search,
        path: path.rows,
        budgetChars,
      });
      return { json: { ...found, from, to } };
    },
  };
}

function askExplore(): Question {
  const symbols = Array.from({ length: 1 + random(3) }, () =>
    oneOf(oneOf(groups)),
  );
  const names = symbols.map(({ name, parent_name }) =>
    parent_name !== null && random(2) === 0 ? `${parent_name}.${name}` : name,
  );
  const args = ["explore", ...names, "--compact"];
  const inPath =
    random(4) === 0
      ? oneOf([symbols[0]!.file_path, symbols[0]!.file_path.split("/")[0]!])
      : undefined;
  if (inPath !== undefined) args.push("--in", inPath);
  const depth = random(3) === 0 ? oneOf([0, 1, 2, 3]) : undefined;
  if (depth !== undefined) args.push("--depth", String(depth));
  const kind =
    random(6) === 0 ? oneOf(["file", "function", "method"]) : undefined;
  if (kind !== undefined) args.push("--kind", kind);
  const budgetChars = random(3) === 0 ? oneOf([500, 3000, 200_000]) : undefined;
  if (budgetChars !== undefined) {
    args.push("--budget-chars", String(budgetChars));
  }
  const opts = { root, names, inPath, depth, kind, budgetChars };
  return { args, opts, answer: () => ({ json: composeExploreResult(opts) }) };
}

function askAffected(): Question {
  const changedPaths = Array.from(
    { length: 1 + random(3) },
    () => oneOf(files).path,
  );
  // One that is gone, which some import may mean.
  if (random(5) === 0) {
    changedPaths.push(oneOf(files).path.replace(/\.[^.]+$/, "-old.ts"));
  }
  const args = [
    "affected",
    ...changedPaths,
    "--json",
    "--with-summary",
    "--no-auto-index",
  ];
  const maxDepth = random(3) === 0 ? oneOf([0, 1, 2, 5]) : undefined;
  if (maxDepth !== undefined) args.push("--params", `max_depth=${maxDepth}`);
  const testGlob =
    random(5) === 0 ? oneOf(["*.test.ts*", "packages/*"]) : undefined;
  if (testGlob !== undefined) args.push("--params", `test_glob=${testGlob}`);
  const testGlobOnly = random(5) === 0;
  if (testGlobOnly) args.push("--test-glob-only");
  const opts = { root, changedPaths, testGlob, maxDepth, testGlobOnly };
  return {
    args,
    opts,
    answer: () => {
      const found = executeAffectedTests(opts);
      if (!found.ok) throw new Error(found.error);
      const { intro, rows, actions } = found;
      const summary = summarizeAffected({ ...opts, tests: rows.length });
      return { json: { answer: intro, actions, matches: rows, summary } };
    },
  };
}

function askImpact(): Question {
  const isFile = random(8) === 0;
  const symbol = oneOf(oneOf(groups));
  const { name, parent_name, file_path } = symbol;
  const target = isFile
    ? oneOf(files).path
    : parent_name !== null && random(3) > 0
      ? `${parent_name}.${name}`
      : name;
  const args = ["impact", target];
  const opts: FindImpactOpts = { target };
  if (random(4) === 0) {
    opts.direction = oneOf(["up", "down"] as const);
    args.push("--direction", opts.direction);
  }
  if (random(4) === 0) {
    opts.depth = oneOf([0, 1, 2, 5]);
    args.push("--depth", String(opts.depth));
  }
  if (random(5) === 0) {
    opts.limit = oneOf([1, 5, 20, 1000]);
    args.push("--limit", String(opts.limit));
  }
  if (!isFile && random(4) === 0) {
    opts.inPath = random(2) === 0 ? file_path : file_path.split("/")[0]!;
    args.push("--in", opts.inPath);
  }
  if (random(8) === 0) {
    opts.skipViaBase = true;
    args.push("--skip-via-base");
  }
  if (random(12) === 0) {
    opts.summary = true;
    args.push("--summary");
  }
  if (random(12) === 0) {
    opts.via = oneOf(["calls", "dependencies", "imports"] as const);
    args.push("--via", opts.via);
  }
  return {
    args,
    opts,
    answer: () => {
      const json = findImpact(db, { ...opts, root });
      return { json, text: formatImpact(json) };
    },
  };
}

const ask = {
  impact: askImpact,
  trace: askTrace,
  explore: askExplore,
  affected: askAffected,
}[command]!;

function run(args: string[]): Promise<string> {
  return new Promise((done) => {
    const child = spawn(program, [...args, "--state-dir", resolve(stateDir!)], {
      cwd: root,
    });
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    if (command === "impact") {
      child.stderr.on("data", (chunk) => (out += chunk));
    } else child.stderr.resume();
    child.on("close", () => done(out));
  });
}

/** The order of the fields says nothing. */
const sorted = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(sorted)
    : typeof value === "object" && value !== null
      ? Object.fromEntries(
          Object.entries(value)
            .toSorted(([a], [b]) => (a < b ? -1 : 1))
            .map(([key, inner]) => [key, sorted(inner)]),
        )
      : value;

function expected({ answer }: Question): { json: string; text?: string } {
  try {
    const { json, text } = answer();
    // Without the fields that are `undefined`.
    const plain = JSON.parse(JSON.stringify(json)) as unknown;
    return { json: JSON.stringify(sorted(plain)), text };
  } catch (error) {
    const { message } = error as Error;
    return { json: JSON.stringify({ error: message }), text: message };
  }
}

function firstDifference(a: string, b: string): string {
  let at = 0;
  while (at < a.length && a[at] === b[at]) at++;
  const around = (text: string) =>
    JSON.stringify(text.slice(Math.max(0, at - 60), at + 140));
  return `  TypeScript ${around(a)}\n  Rust       ${around(b)}`;
}

/** Both versions in one process each, the better of two rounds. */
function compareTimes(questions: readonly Question[]): void {
  const program = resolve(import.meta.dirname, "../target/fast/examples/time");
  const lines = questions.map(({ opts }) =>
    JSON.stringify({ command, ...opts }),
  );
  const timeRust = (): number[] =>
    execFileSync(program, [resolve(stateDir!), root], {
      input: lines.join("\n"),
      encoding: "utf8",
    })
      .trim()
      .split("\n")
      .map((line) => Number(line.split(" ")[0]));
  const timeTypeScript = (): number[] =>
    questions.map((question) => {
      const start = performance.now();
      expected(question);
      return performance.now() - start;
    });
  const best = (time: () => number[]): number[] => {
    const [first, second] = [time(), time()];
    return first.map((ms, at) => Math.min(ms, second[at]!));
  };
  const [ts, rust] = [best(timeTypeScript), best(timeRust)];
  const sum = (times: number[]) =>
    Math.round(times.reduce((all, time) => all + time, 0));
  const slower = questions
    .map(({ args }, at) => ({ args, ts: ts[at]!, rust: rust[at]! }))
    .filter((time) => time.rust > time.ts)
    .toSorted((a, b) => b.rust - b.ts - (a.rust - a.ts));
  console.log(
    `${root.split("/").at(-1)}: ${questions.length} times ${command}. TypeScript ${sum(ts)} ms, Rust ${sum(rust)} ms, slower in ${slower.length}.`,
  );
  for (const { args, ts, rust } of slower.slice(0, 5)) {
    console.log(
      `  ${ts.toFixed(1)} ms, now ${rust.toFixed(1)} ms: ${args.join(" ")}`,
    );
  }
}

async function compareAnswers(questions: readonly Question[]): Promise<void> {
  let different = 0;
  let better = 0;
  let errors = 0;
  for (const question of questions) {
    const { json, text } = expected(question);
    if (json.startsWith('{"error"')) errors++;
    const isImpact = command === "impact";
    const [asJson, asText] = await Promise.all([
      run(isImpact ? [...question.args, "--json"] : question.args),
      isImpact ? run(question.args) : undefined,
    ]);
    // For constants and types, only this version names imports that lead nowhere.
    if (asJson.includes('"note":"Uses may be missing: ')) {
      better++;
      continue;
    }
    const rust = JSON.stringify(sorted(JSON.parse(asJson || "null")));
    const pairs = [
      ["JSON", json, rust],
      ["text", text, asText?.replace(/\n$/, "")],
    ] as const;
    const wrong = pairs.filter(([, a, b]) => b !== undefined && a !== b);
    if (wrong.length === 0) continue;
    different++;
    console.log(
      `${question.args.join(" ")} (${wrong.map(([kind]) => kind).join(", ")})`,
    );
    console.log(firstDifference(wrong[0]![1]!, wrong[0]![2]!));
  }
  console.log(
    `${root.split("/").at(-1)}: ${count} times ${command} (${errors} without an answer), ${different} different, ${better} better.`,
  );
  process.exitCode = different > 0 ? 1 : 0;
}

const questions = Array.from({ length: Number(count) }, ask);
if (process.env["TIME"] === "1") compareTimes(questions);
else await compareAnswers(questions);
