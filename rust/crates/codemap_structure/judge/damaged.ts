/**
 * What is left of a file after one mistake, as an edit in progress leaves it.
 *
 *   bun rust/crates/codemap_structure/judge/damaged.ts <codemap> <ending> <folder>...
 *
 * Each file is read whole and then once with one mistake. A name that the whole file
 * has and the damaged one hasn't is lost, and the other way round it is made up. Both
 * are only wrong if the answer doesn't say that something can't be read there.
 */
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

interface Named {
  name: string;
  /** Without the lines, which the mistake moves. */
  text: string;
  is_marked: boolean;
}

/** Each leaves a file as an edit may leave it. Nothing if there is no place for it. */
const DAMAGES: ((text: string, at: number) => string | undefined)[] = [
  ...["{", "}", "(", ")", ";", '"'].map(
    (sign) => (text: string, at: number) => {
      const found = text.indexOf(sign, at);
      return found < 0
        ? undefined
        : text.slice(0, found) + text.slice(found + 1);
    },
  ),
  (text, at) => {
    const line = text.indexOf("\n", at);
    return line < 0
      ? undefined
      : `${text.slice(0, line + 1)}foo bar ${text.slice(line + 1)}`;
  },
  (text, at) => text.slice(0, at) + text.slice(text.indexOf("\n", at)),
];

const SQL = `
  SELECT s.file_path, COALESCE(s.parent_name || '.', '') || s.name, s.kind || ' ' || s.signature,
    EXISTS (SELECT 1 FROM parse_errors e WHERE e.file_path = s.file_path
            AND e.line <= s.line_end + 1 AND e.line_end >= s.line_start - 1)
  FROM symbols s WHERE s.file_path LIKE '%' || ?1 ORDER BY s.id`;

const [program, ending, ...folders] = process.argv.slice(2);
if (!program || !ending || folders.length === 0) {
  console.error(
    "bun rust/crates/codemap_structure/judge/damaged.ts <codemap> <ending> <folder>...",
  );
  process.exit(1);
}
const codemap = resolve(program);
const work = mkdtempSync(join(tmpdir(), "codemap-damaged-"));

function read(folder: string) {
  const state = mkdtempSync(join(work, "state-"));
  writeFileSync(
    join(state, "config.json"),
    '{ "moreLanguages": true, "excludeDirNames": [] }',
  );
  const args = ["--root", folder, "--state-dir", state];
  const { status, stderr } = spawnSync(codemap, args, { encoding: "utf8" });
  if (status !== 0) throw new Error(stderr);
  const db = new Database(join(state, "index.db"));
  const found = new Map<string, Named[]>();
  for (const row of db.query(SQL).values(ending!) as [
    string,
    string,
    string,
    number,
  ][]) {
    const [file, name, text, is_marked] = row;
    if (!found.has(file)) found.set(file, []);
    found.get(file)!.push({ name, text, is_marked: is_marked === 1 });
  }
  const errors = db
    .query("SELECT DISTINCT file_path FROM parse_errors")
    .values();
  db.close();
  return { found, broken: new Set(errors.flat() as string[]) };
}

/** Always the same places, so that two versions can be compared. */
function random(seed: number) {
  return () => {
    seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
    return seed / 2 ** 31;
  };
}

function report(title: string, items: string[], all: number) {
  const share = ((100 * items.length) / all).toFixed(2);
  console.log(`  ${title}: ${items.length} (${share} %)`);
  for (const item of items.slice(0, 6)) console.log(`    ${item}`);
}

function compare(folder: string) {
  const whole = read(folder);
  const next = random(7);
  const damaged = mkdtempSync(join(work, "damaged-"));
  const files: string[] = [];
  for (const file of whole.found.keys()) {
    if (whole.broken.has(file)) continue;
    const text = readFileSync(join(folder, file), "utf8");
    const damage = DAMAGES[Math.floor(next() * DAMAGES.length)]!;
    const changed = damage(text, Math.floor(next() * text.length));
    if (changed === undefined) continue;
    mkdirSync(dirname(join(damaged, file)), { recursive: true });
    writeFileSync(join(damaged, file), changed);
    files.push(file);
  }
  const after = read(damaged);
  const [lost, made_up, unsaid]: string[][] = [[], [], []];
  let all = 0;
  let marked = 0;
  for (const file of files) {
    if (!after.broken.has(file)) continue;
    const [before, now] = [whole.found.get(file)!, after.found.get(file) ?? []];
    all += before.length;
    marked += now.filter((one) => one.is_marked).length;
    const rest = new Map<string, number>();
    for (const { text } of now) rest.set(text, (rest.get(text) ?? 0) + 1);
    for (const { name, text } of before) {
      const left = rest.get(text) ?? 0;
      if (left === 0) lost!.push(`${file} ${name}`);
      rest.set(text, left - 1);
    }
    const known = new Map<string, number>();
    for (const { text } of before) known.set(text, (known.get(text) ?? 0) + 1);
    for (const { name, text, is_marked } of now) {
      const left = known.get(text) ?? 0;
      known.set(text, left - 1);
      if (left > 0) continue;
      made_up!.push(`${file} ${name}`);
      if (!is_marked) unsaid!.push(`${file} ${name}: ${text.slice(0, 90)}`);
    }
  }
  const broken = files.filter((file) => after.broken.has(file)).length;
  console.log(
    `${folder}: ${broken} of ${files.length} damaged files have an error, with ${all} definitions, ${marked} marked`,
  );
  report("lost", lost!, all);
  report("another signature or made up", made_up!, all);
  report("of these, without a mark", unsaid!, all);
}

try {
  for (const folder of folders) compare(resolve(folder));
} finally {
  rmSync(work, { recursive: true });
}
