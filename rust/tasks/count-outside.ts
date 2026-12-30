/**
 * How many tests of the TypeScript version fail with the Rust program, without
 * those of `wanted-differences.md`. Also names the entries of that list that
 * pass by now, so that it stays true.
 *
 * bun rust/tasks/count-outside.ts [--jobs 4] [--keep <folder>] [test files]
 */
import { spawn } from "node:child_process";
import {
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

const TOP = resolve(import.meta.dirname, "../..");
const LIST = join(import.meta.dirname, "wanted-differences.md");
/** These need their own stand-ins, because they call functions and no command. */
const CALLS_CHANGES = /\b(?:handleChanges|renderReports|renderGateComment)\b/;
const READS_AN_INDEX = new Set(
  [
    "boundary-rules",
    "clone-index",
    "constructor-param-scope",
    "graph-edges",
    "heritage-star-barrels",
    "incremental-derived",
    "namespace-incremental",
    "new-index-choice",
    "object-function-calls",
    "query-freshness",
    "rule-packs",
    "run-index",
    "scoped-index",
    "tracked-exceptions",
    "type-and-value",
    "update-equals-rebuild",
  ].map((name) => `src/application/${name}.test.ts`),
);

interface Result {
  file: string;
  failed: string[];
  /**
   * How many tests asked the Rust program, how many may use an answer from
   * before the tests of the file, and how many never asked. See `note-start.ts`.
   */
  asked: number;
  shared: number;
  silent: number;
  /** It ended before its last test. */
  isBroken: boolean;
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    jobs: { type: "string", default: "4" },
    keep: { type: "string" },
  },
});
const folder = values.keep ?? mkdtempSync(join(tmpdir(), "codemap-outside-"));
mkdirSync(folder, { recursive: true });

async function run(file: string): Promise<Result> {
  const name = join(folder, file.replaceAll("/", "_"));
  const asked = `${name}.asked`;
  writeFileSync(asked, "");
  const preloads = ["./rust/tasks/against-rust.ts"];
  if (CALLS_CHANGES.test(readFileSync(join(TOP, file), "utf8")))
    preloads.push("./rust/tasks/changes-against-rust.ts");
  if (READS_AN_INDEX.has(file)) preloads.push("./rust/tasks/index-in-rust.ts");
  const child = spawn(
    process.execPath,
    [
      "test",
      // One test waits three times for the 20 s of a server.
      "--timeout",
      "200000",
      ...preloads.flatMap((preload) => ["--preload", preload]),
      `./${file}`,
    ],
    { cwd: TOP, env: { ...process.env, CODEMAP_ASKED: asked } },
  );
  let said = "";
  for (const stream of [child.stdout, child.stderr])
    stream.setEncoding("utf8").on("data", (text: string) => (said += text));
  await new Promise((done) => child.once("close", done));
  writeFileSync(`${name}.log`, said);
  const tests = readFileSync(asked, "utf8").split("\n");
  const marked = (mark: string) => tests.filter((one) => one === mark).length;
  const counted = (word: string) =>
    new RegExp(`^ *(\\d+) ${word}$`, "m").exec(said)?.[1];
  const failed = [...said.matchAll(/^\(fail\) (.+?)(?: \[[\d.]+ms\])?$/gm)];
  return {
    file,
    // Some versions of Bun print them again at the end.
    failed: [...new Set(failed.map(([, test]) => test!))],
    asked: marked("1"),
    shared: marked("2"),
    silent: marked("0"),
    isBroken: counted("pass") === undefined || /^ *\d+ errors?$/m.test(said),
  };
}

/** The kind of each entry, by its file and then by its test. */
function readList(): Map<string, Map<string, string>> {
  const files = new Map<string, Map<string, string>>();
  let [kind, tests] = ["", new Map<string, string>()];
  for (const line of readFileSync(LIST, "utf8").split("\n")) {
    if (line.startsWith("## ")) kind = line.slice(3);
    if (line.startsWith("### ")) {
      const file = line.slice(4);
      tests = files.get(file) ?? new Map<string, string>();
      files.set(file, tests);
    }
    if (line.startsWith("- ")) tests.set(line.slice(2), kind);
  }
  return files;
}

/** An entry is the name of the test, a colon and the reason. */
const isAbout = (entry: string, test: string) => entry.startsWith(`${test}: `);

/** These hold what the TypeScript version answers. Rust has its own half of them. */
const SHARED_CASES = /-cases\.test\.ts$/;

const all = positionals.length
  ? positionals
  : [...new Bun.Glob("src/**/*.test.ts").scanSync(TOP)]
      .filter((file) => !SHARED_CASES.test(file))
      .sort();
const left = [...all];
const results: Result[] = [];
const work = async () => {
  for (let file = left.shift(); file !== undefined; file = left.shift())
    results.push(await run(file));
};
await Promise.all(Array.from({ length: Number(values.jobs) }, work));

const list = readList();
const isListed = (file: string, test: string) =>
  [...(list.get(file)?.keys() ?? [])].some((entry) => isAbout(entry, test));
// On a busy machine, a test can wait too long. What fails alone too, counts.
for (const [at, { file, failed, isBroken }] of results.entries()) {
  if (isBroken || failed.some((test) => !isListed(file, test)))
    results[at] = await run(file);
}

if (values.keep === undefined) rmSync(folder, { recursive: true });

const outside = results.filter((one) => one.asked + one.shared > 0);
const open: string[] = [];
const over: string[] = [];
const kinds = new Map<string, number>();
for (const { file, failed, asked, shared, isBroken } of results) {
  const entries = list.get(file) ?? new Map<string, string>();
  if (isBroken) open.push(`${file}: ended early`);
  for (const test of failed) {
    const entry = [...entries].find(([text]) => isAbout(text, test));
    if (entry) kinds.set(entry[1], (kinds.get(entry[1]) ?? 0) + 1);
    else if (asked + shared > 0) open.push(`${file}: ${test}`);
    else open.push(`${file}: ${test} (it never asks codemap)`);
  }
  for (const entry of entries.keys()) {
    if (!failed.some((test) => isAbout(entry, test)))
      over.push(`${file}: ${entry.slice(0, 120)}`);
  }
}
for (const file of list.keys())
  if (!existsSync(join(TOP, file))) over.push(`${file}: there is no such file`);

const sum = (count: (one: Result) => number) =>
  outside.reduce((all, one) => all + count(one), 0);
const failed = sum((one) => one.failed.length);
console.log(
  `${sum((one) => one.asked)} tests in ${outside.length} of ${results.length} files ask the Rust program. ${failed} fail.`,
);
console.log(
  `Another ${sum((one) => one.shared)} may use what was asked before the first test.`,
);
console.log(
  `Another ${sum((one) => one.silent)} in these files never ask it, so they don't count.`,
);
for (const [kind, count] of kinds)
  console.log(`  ${count} on the list: ${kind}`);
console.log(`Open: ${open.length}`);
for (const line of open.sort()) console.log(`  ${line}`);
if (over.length > 0) {
  console.log(`On the list, but they pass or are gone: ${over.length}`);
  for (const line of over.sort()) console.log(`  ${line}`);
}
process.exitCode = open.length + over.length > 0 ? 1 : 0;
