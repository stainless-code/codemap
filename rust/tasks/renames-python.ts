import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { copyWithPython, findings, run } from "./pyright";
import type { Finding } from "./pyright";
import { createRandom, pick } from "./random";

const [project, folder, seed, count] = process.argv.slice(2);
if (!project || !folder || !seed || !count) {
  console.error(
    `Usage: bun tasks/renames-python.ts <project> <own folder> <seed> <count>

Renames random functions, classes and variables of modules in Python in a copy of a
Git project, one after the other. Then Pyright may find nothing new that the answers
don't name, and Python has to compile every file. Pyright comes from "uvx pyright", or
from the command in PYRIGHT. Exit code 1 if something is wrong.`,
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
  summary: { rows_applied: number };
  skipped_uses?: { file_path: string; line_start: number }[];
}

run(root, "git", ["reset", "-q", "--hard"]);
run(root, "git", ["clean", "-fdq", "-e", ".codemap"]);
const compile = (): string =>
  run(root, "python3", ["-m", "compileall", "-q", "-f", "."]);
const before = findings(root);
const compiledBefore = compile();
run(root, PROGRAM, ["--full"]);
const index = new Database(join(root, ".codemap/index.db"), { readonly: true });
const symbols = index
  .query<{ name: string; file_path: string }, []>(
    `SELECT DISTINCT s.name, s.file_path FROM symbols s
     JOIN files f ON f.path = s.file_path AND f.language = 'python'
     WHERE s.scope_local_id = 0 ORDER BY s.file_path, s.name_line, s.name`,
  )
  .all();
index.close();

const counts = { renamed: 0, refused: 0, places: 0, named: 0 };
const refusals = new Map<string, number>();
const named = new Set<string>();
const commands: string[] = [];
const done = new Set<string>();
for (let at = 0; at < Number(count); at++) {
  const { name, file_path: file } = pick(random, symbols);
  if (done.has(`${file} ${name}`)) continue;
  done.add(`${file} ${name}`);
  const [, start] = /^(_*)/.exec(name)!;
  const fresh = `${start}renamed${at}_${name.slice(start!.length)}`;
  const args = ["rename", name, fresh, "--define-in", file];
  const out = run(root, PROGRAM, [...args, "--yes", "--json"]);
  let answer: Answer;
  try {
    answer = JSON.parse(out) as Answer;
  } catch {
    throw new Error(`codemap ${args.join(" ")}\n${out}`);
  }
  if (!answer.applied) {
    counts.refused++;
    const reason = (answer.error ?? JSON.stringify(answer))
      .replaceAll(/"[^"]*"/g, "TEXT")
      .replaceAll(/\S*[/.]\S*/g, "PLACE")
      .slice(0, 110);
    refusals.set(reason, (refusals.get(reason) ?? 0) + 1);
    if (process.env.SHOW)
      console.log(`refused codemap ${args.join(" ")}\n  ${answer.error}`);
    continue;
  }
  counts.renamed++;
  counts.places += answer.summary.rows_applied;
  counts.named += answer.skipped_uses?.length ?? 0;
  commands.push(`codemap ${args.join(" ")}`);
  for (const place of answer.skipped_uses ?? [])
    named.add(`${place.file_path}:${place.line_start}`);
}

/** As it was called before. */
const plain = (text: string): string => text.replaceAll(/renamed\d+_/g, "");
const keyOf = ({ file, text }: Finding): string => plain(`${file} ${text}`);
const left = new Map<string, number>();
for (const finding of before) {
  const key = keyOf(finding);
  left.set(key, (left.get(key) ?? 0) + 1);
}
const fresh = findings(root).filter((finding) => {
  const times = left.get(keyOf(finding)) ?? 0;
  left.set(keyOf(finding), times - 1);
  return times <= 0 && !named.has(`${finding.file}:${finding.line}`);
});
for (const { file, line, text } of fresh.slice(0, 40)) {
  const code = readFileSync(join(root, file), "utf8").split("\n")[line - 1];
  console.log(`WRONG ${file}:${line} ${text.slice(0, 300)}\n    ${code}`);
}
const compiled = compile();
const isCompiled =
  compiled.split("\n").length === compiledBefore.split("\n").length;
if (!isCompiled) console.log(`WRONG ${compiled.slice(0, 2000)}`);
if (process.env.SHOW) console.log(commands.join("\n"));
console.log(JSON.stringify({ ...counts, wrong: fresh.length, isCompiled }));
for (const [reason, times] of [...refusals].toSorted((a, b) => b[1] - a[1]))
  console.log(`${times} ${reason}`);
process.exit(fresh.length > 0 || !isCompiled ? 1 : 0);
