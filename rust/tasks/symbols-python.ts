import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { copyWithPython, findings, loaded, run } from "./pyright";
import type { Finding } from "./pyright";
import { createRandom, pick } from "./random";

const [project, folder, seed, count] = process.argv.slice(2);
if (!project || !folder || !seed || !count) {
  console.error(
    `Usage: bun tasks/symbols-python.ts <project> <own folder> <seed> <count>

Moves random functions, classes and variables in Python to other files in a copy of a
Git project, one after the other. Then Pyright may find nothing new that the answers
don't name, and Python has to load every module that it could load before. Pyright
comes from "uvx pyright", or from the command in PYRIGHT. Python comes from PYTHON,
and needs the packages of the project. Exit code 1 if something is wrong.`,
  );
  process.exit(2);
}

const PROGRAM =
  process.env.CODEMAP_PROGRAM ??
  resolve(import.meta.dirname, "../target/fast/codemap");
const root = copyWithPython(project, folder);
const random = createRandom(Number(seed));

interface Answer {
  applied?: boolean;
  error?: string;
  left_alone: { file_path: string; line_start: number }[];
}

const restore = (): void => {
  run(root, "git", ["reset", "-q", "--hard"]);
  run(root, "git", ["clean", "-fdq", "-e", ".codemap"]);
};

restore();
const before = findings(root);
const loadedBefore = loaded(root);
if (![...loadedBefore.values()].includes("ok"))
  throw new Error(`Python can't load the project: ${[...loadedBefore][0]}`);
run(root, PROGRAM, ["--full"]);
interface Symbol {
  name: string;
  file_path: string;
}
const read = (): Symbol[] => {
  const index = new Database(join(root, ".codemap/index.db"), {
    readonly: true,
  });
  const symbols = index
    .query<Symbol, []>(
      `SELECT DISTINCT s.name, s.file_path FROM symbols s
       JOIN files f ON f.path = s.file_path AND f.language = 'python'
       WHERE s.scope_local_id = 0 AND f.path LIKE '%.py'
       ORDER BY s.file_path, s.name_line, s.name`,
    )
    .all();
  index.close();
  return symbols;
};

const all = read();
const isTest = (path: string): boolean => /(^|\/)(tests?|t)\//.test(path);
const code = all.filter(({ file_path }) => !isTest(file_path));
/** Most names are those of tests, which seldom move. */
const symbols = [
  ...code,
  ...all
    .filter(({ file_path }) => isTest(file_path))
    .filter((_, at) => at % 5 === 0),
];
const files = [...new Set(all.map(({ file_path }) => file_path))];
const counts = { moved: 0, refused: 0, named: 0 };
const refusals = new Map<string, number>();
const named = new Set<string>();
const commands: string[] = [];
const move = (from: string, to: string, more: readonly string[]): Answer => {
  const args = ["move", from, to, "--yes", "--json", ...more];
  const out = run(root, PROGRAM, args);
  try {
    return JSON.parse(out) as Answer;
  } catch {
    throw new Error(`codemap ${args.join(" ")}\n${out}`);
  }
};
for (let at = 0; at < Number(count); at++) {
  const { name, file_path: file } = pick(random, symbols);
  // Nobody moves the code of a program to its tests.
  const others = files.filter(
    (path) => path !== file && (isTest(file) || !isTest(path)),
  );
  const beside = others.filter((path) => dirname(path) === dirname(file));
  const isNear = random(3) > 0 && beside.length > 0;
  const to =
    random(2) === 0
      ? join(dirname(isNear ? file : pick(random, others)), `moved${at}.py`)
      : pick(random, isNear ? beside : others);
  let from = `${file}#${name}`;
  let answer = move(from, to, []);
  const together = /Move them together: codemap move (\S+)/.exec(
    answer.error ?? "",
  );
  if (together) {
    from = together[1]!;
    answer = move(from, to, []);
  }
  const more: string[] = [];
  if (answer.error?.includes("With --keep-export")) {
    more.push("--keep-export");
    answer = move(from, to, more);
  }
  const command = `codemap move ${[from, to, ...more].join(" ")}`;
  if (!answer.applied) {
    counts.refused++;
    const reason = (answer.error ?? JSON.stringify(answer))
      .replaceAll(/`[^`]*`/g, "TEXT")
      .replaceAll(/\S*[/.]\S*/g, "PLACE")
      .slice(0, 110);
    refusals.set(reason, (refusals.get(reason) ?? 0) + 1);
    if (process.env.SHOW) console.log(`refused ${command}\n  ${answer.error}`);
    continue;
  }
  counts.moved++;
  counts.named += answer.left_alone.length;
  commands.push(command);
  for (const place of answer.left_alone)
    named.add(`${place.file_path}:${place.line_start}`);
}

const keyOf = ({ text }: Finding): string => text;
const left = new Map<string, number>();
for (const finding of before)
  left.set(keyOf(finding), (left.get(keyOf(finding)) ?? 0) + 1);
const fresh = findings(root).filter((finding) => {
  const times = left.get(keyOf(finding)) ?? 0;
  // A package that isn't installed, in one more file.
  if (times === 0 && /reportMissing|unknown import symbol/.test(finding.text))
    return !before.some(({ text }) => text === finding.text);
  left.set(keyOf(finding), times - 1);
  return times <= 0 && !named.has(`${finding.file}:${finding.line}`);
});
for (const { file, line, text } of fresh.slice(0, 40)) {
  const code = readFileSync(join(root, file), "utf8").split("\n")[line - 1];
  console.log(`WRONG ${file}:${line} ${text.slice(0, 300)}\n    ${code}`);
}
let broken = 0;
for (const [file, said] of loaded(root)) {
  const was = loadedBefore.get(file) ?? "ok";
  if (said === "ok" || said === was) continue;
  broken++;
  console.log(`WRONG ${file} can't be loaded: ${said}\n    before: ${was}`);
}
if (process.env.SHOW) console.log(commands.join("\n"));
const could = [...loadedBefore.values()].filter((said) => said === "ok").length;
console.log(
  JSON.stringify({ ...counts, wrong: fresh.length, broken, loaded: could }),
);
for (const [reason, times] of [...refusals].toSorted((a, b) => b[1] - a[1]))
  console.log(`${times} ${reason}`);
console.log(`in ${basename(root)}`);
process.exit(fresh.length > 0 || broken > 0 ? 1 : 0);
