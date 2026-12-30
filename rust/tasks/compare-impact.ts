// Asks both versions the same random questions about one index, and compares
// the answers as text and as JSON.
//
//   bun tasks/compare-impact.ts <folder with index.db> <project> [count] [seed]
import { spawn } from "node:child_process";
import { resolve } from "node:path";

import { findImpact } from "../../src/application/impact-answer";
import type { FindImpactOpts } from "../../src/application/impact-answer";
import { formatImpact } from "../../src/application/impact-text";
import { bootstrapCodemap } from "../../src/cli/bootstrap-codemap";
import { openReadonlyDb } from "../../src/db";

const [stateDir, project, count = "60", seed = "1"] = process.argv.slice(2);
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
  opts: FindImpactOpts;
}

function ask(): Question {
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
  return { args, opts };
}

function run(args: string[]): Promise<{ out: string; time: number }> {
  const start = performance.now();
  return new Promise((done) => {
    const child = spawn(program, [...args, "--state-dir", resolve(stateDir!)], {
      cwd: root,
    });
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (out += chunk));
    child.on("close", () => done({ out, time: performance.now() - start }));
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

function expected({ opts }: Question): { json: string; text: string } {
  try {
    const answer = findImpact(db, { ...opts, root });
    return { json: JSON.stringify(sorted(answer)), text: formatImpact(answer) };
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

let different = 0;
let errors = 0;
const times: { args: string; ts: number; rust: number }[] = [];
for (let at = 0; at < Number(count); at++) {
  const question = ask();
  const start = performance.now();
  const { json, text } = expected(question);
  const ts = performance.now() - start;
  if (json.startsWith('{"error"')) errors++;
  const [asJson, asText] = await Promise.all([
    run([...question.args, "--json"]),
    run(question.args),
  ]);
  const rust = JSON.stringify(sorted(JSON.parse(asJson.out || "null")));
  const pairs = [
    ["JSON", json, rust],
    ["text", text, asText.out.replace(/\n$/, "")],
  ] as const;
  const wrong = pairs.filter(([, a, b]) => a !== b);
  if (wrong.length > 0) {
    different++;
    console.log(
      `${question.args.join(" ")} (${wrong.map(([kind]) => kind).join(", ")})`,
    );
    console.log(firstDifference(wrong[0]![1], wrong[0]![2]));
  }
  times.push({ args: question.args.join(" "), ts, rust: asJson.time });
}
const sum = (key: "ts" | "rust") =>
  Math.round(times.reduce((all, time) => all + time[key], 0));
console.log(
  `${root.split("/").at(-1)}: ${count} questions (${errors} without an answer), ${different} different. TypeScript ${sum("ts")} ms in one process, Rust ${sum("rust")} ms with starting.`,
);
for (const { args, ts, rust } of times
  .toSorted((a, b) => b.rust - b.ts - (a.rust - a.ts))
  .slice(0, Number(process.env["SLOWEST"] ?? 0))) {
  console.log(`  ${Math.round(ts)} ms, now ${Math.round(rust)} ms: ${args}`);
}
process.exitCode = different > 0 ? 1 : 0;
