/**
 * Compares what codemap reads in Go files with what Go's own parser reads.
 *
 *   bun rust/crates/codemap_go/judge/compare.ts <codemap> <folder>...
 *
 * Each folder is read as it is, and then once more with one mistake in each file, as
 * an edit leaves it. Needs `go`. Writes only into the temp folder.
 */
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

/** `file kind name`, with the lines. */
type Found = Map<string, string[]>;

/** Types, whose brackets call nothing. Codemap leaves them out. */
const TYPES = new Set(
  "any bool byte comparable complex128 complex64 error float32 float64 int int16 int32 int64 int8 rune string uint uint16 uint32 uint64 uint8 uintptr".split(
    " ",
  ),
);

/** A function is stored as one, however it was written: `var f = func() {}`. */
const SQL = `
  SELECT file_path, CASE WHEN kind = 'method' AND body_line_count IS NULL THEN 'member' ELSE kind END,
         COALESCE(parent_name || '.', '') || name,
         CASE WHEN kind IN ('function', 'method') THEN line_start ELSE name_line END, line_end
  FROM symbols WHERE scope_local_id = 0
  UNION ALL SELECT file_path, 'exported', COALESCE(parent_name || '.', '') || name, line_start, line_start
  FROM symbols WHERE scope_local_id = 0 AND is_exported AND body_line_count IS NOT NULL
  UNION ALL SELECT file_path, 'import', source, line_number, line_number FROM imports
  UNION ALL SELECT n.path, 'call', c.callee_name, c.line_start, c.line_start
  FROM calls c JOIN file_numbers n ON n.id = c.file
  UNION ALL SELECT file_path, 'parameter', owner_name || ' ' || name, line_start, line_start
  FROM function_params p WHERE EXISTS (
    SELECT 1 FROM symbols s
    WHERE s.file_path = p.file_path AND s.name = p.owner_name AND s.scope_local_id = 0
      AND p.line_start BETWEEN s.line_start AND s.line_end)
  UNION ALL SELECT DISTINCT file_path, 'broken', '', 0, 0 FROM parse_errors`;

/** Their last line says something. That of others is only a detail. */
const WITH_END = new Set(["function", "method"]);

const work = mkdtempSync(join(tmpdir(), "codemap-go-judge-"));

const add = (found: Found, key: string, line: string) =>
  found.set(key, [...(found.get(key) ?? []), line]);

function run(program: string, args: string[], cwd?: string): string {
  const { status, stdout, stderr } = spawnSync(program, args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 2 ** 31,
  });
  if (status !== 0) throw new Error(`${program} ${args.join(" ")}\n${stderr}`);
  return stdout;
}

function add_row(found: Found, row: string[]) {
  const [file, kind, name, start, end] = row as [
    string,
    string,
    string,
    string,
    string,
  ];
  const last = kind === "call" ? name.split(".").pop()! : name;
  if ((kind === "call" && TYPES.has(last)) || last.endsWith("._")) return;
  if (kind === "parameter" && last.endsWith(" _")) return;
  add(
    found,
    `${file}\t${kind}\t${last}`,
    WITH_END.has(kind) ? `${start}-${end}` : start,
  );
}

function by_go(folder: string): Found {
  const found: Found = new Map();
  for (const line of run(judge, [folder]).split("\n")) {
    if (line) add_row(found, line.split("\t"));
  }
  return found;
}

function by_codemap(folder: string): Found {
  const state = mkdtempSync(join(work, "state-"));
  writeFileSync(join(state, "config.json"), '{ "go": true }');
  run(codemap, ["--root", folder, "--state-dir", state]);
  const db = new Database(join(state, "index.db"));
  const found: Found = new Map();
  const isGo = (file: string) => file.endsWith(".go");
  for (const row of db.query(SQL).values() as unknown[][]) {
    if (isGo(String(row[0]))) add_row(found, row.map(String));
  }
  db.close();
  rmSync(state, { recursive: true });
  return found;
}

/** What only one of them has. */
function without(all: Found, other: Found): string[] {
  const left: string[] = [];
  for (const [key, lines] of all) {
    const others = [...(other.get(key) ?? [])];
    for (const line of lines) {
      const at = others.indexOf(line);
      if (at < 0) left.push(`${key.replaceAll("\t", " ")} ${line}`);
      else others.splice(at, 1);
    }
  }
  return left;
}

function report(title: string, items: string[]) {
  console.log(`  ${title}: ${items.length}`);
  for (const item of items.slice(0, 12)) console.log(`    ${item}`);
}

const of_file = (key: string) => key.split("\t")[0]!;

function compare_whole(folder: string): Found {
  const [go, ours] = [by_go(folder), by_codemap(folder)];
  const broken = new Set(
    [...go.keys()].filter((key) => key.includes("\tbroken\t")).map(of_file),
  );
  const isJudged = ([key]: [string, string[]]) =>
    !broken.has(of_file(key)) || key.includes("\tbroken\t");
  const judged = new Map([...ours].filter(isJudged));
  // `var f = func() {}` is a function for codemap, with its parameters.
  const variables = without(go, judged).filter((item) =>
    / (var|const) /.test(item),
  );
  const names = new Set(variables.map((item) => item.replace(/ \d+$/, "")));
  const isVariable = (item: string) => {
    const [file, kind, name] = item.split(" ") as [string, string, string];
    return (
      ["function", "exported", "parameter"].includes(kind) &&
      names.has(`${file} var ${name}`)
    );
  };
  const extra = without(judged, go).filter((item) => !isVariable(item));
  const functions = new Set(
    without(judged, go).map((item) => item.split(" ").slice(0, 3).join(" ")),
  );
  const missing = without(go, judged).filter((item) => {
    const [file, kind, name] = item.split(" ");
    return !(kind === "var" && functions.has(`${file} function ${name}`));
  });
  const items = [...go.values()].reduce((sum, lines) => sum + lines.length, 0);
  console.log(`${folder}: ${items} items, ${broken.size} broken files`);
  report("missing", missing);
  report("made up", extra);
  return go;
}

/** Each leaves a file as an edit may leave it. Nothing if there is no place for it. */
const DAMAGES: [string, (text: string, at: number) => string | undefined][] = [
  ...["{", "}", "(", ")", '"', "`"].map((sign): (typeof DAMAGES)[number] => [
    `without a ${sign}`,
    (text, at) => {
      const found = text.indexOf(sign, at);
      return found < 0
        ? undefined
        : text.slice(0, found) + text.slice(found + 1);
    },
  ]),
  [
    "with a word too many",
    (text, at) => {
      const line = text.indexOf("\n\t", at);
      return line < 0
        ? undefined
        : `${text.slice(0, line + 2)}foo bar ${text.slice(line + 2)}`;
    },
  ],
  [
    "with half a line",
    (text, at) => text.slice(0, at) + text.slice(text.indexOf("\n", at)),
  ],
];

/** Always the same places, so that two versions can be compared. */
function random(seed: number) {
  return () => {
    seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
    return seed / 2 ** 31;
  };
}

const NAMED = /\t(function|method|struct|interface|type|const|var)\t/;

function compare_damaged(folder: string, before: Found) {
  const next = random(7);
  const damaged = mkdtempSync(join(work, "damaged-"));
  const names = new Map<string, Set<string>>();
  for (const key of before.keys()) {
    const [file, kind, name] = key.split("\t") as [string, string, string];
    if (!names.has(file)) names.set(file, new Set());
    if (NAMED.test(key)) names.get(file)!.add(name);
    if (kind === "broken") names.delete(file);
  }
  const damages = new Map<string, string>();
  for (const file of names.keys()) {
    const text = readFileSync(join(folder, file), "utf8");
    const [title, damage] = DAMAGES[Math.floor(next() * DAMAGES.length)]!;
    const changed = damage(text, Math.floor(next() * text.length));
    if (changed === undefined) continue;
    mkdirSync(dirname(join(damaged, file)), { recursive: true });
    writeFileSync(join(damaged, file), changed);
    damages.set(file, title);
  }
  const [go, ours] = [by_go(damaged), by_codemap(damaged)];
  const found = new Map<string, Set<string>>();
  for (const key of ours.keys()) {
    const [file, , name] = key.split("\t") as [string, string, string];
    if (NAMED.test(key))
      found.set(file, (found.get(file) ?? new Set()).add(name));
  }
  const [lost, made_up, silent]: [string[], string[], string[]] = [[], [], []];
  let all = 0;
  for (const [file, title] of damages) {
    if (!go.has(`${file}\tbroken\t`)) continue;
    if (!ours.has(`${file}\tbroken\t`)) silent.push(`${file} ${title}`);
    const [wanted, has] = [names.get(file)!, found.get(file) ?? new Set()];
    all += wanted.size;
    for (const name of wanted)
      if (!has.has(name)) lost.push(`${file} ${name}, ${title}`);
    for (const name of has)
      if (!wanted.has(name)) made_up.push(`${file} ${name}, ${title}`);
  }
  console.log(`${folder}, damaged: ${all} names in broken files`);
  report("lost", lost);
  report("made up", made_up);
  report("broken files that don't say so", silent);
  rmSync(damaged, { recursive: true });
}

const [program, ...folders] = process.argv.slice(2);
if (!program || folders.length === 0) {
  console.error(
    "bun rust/crates/codemap_go/judge/compare.ts <codemap> <folder>...",
  );
  process.exit(1);
}
const codemap = resolve(program);
const judge = join(work, "judge");
cpSync(import.meta.dir, join(work, "source"), { recursive: true });
run("go", ["build", "-o", judge, "."], join(work, "source"));
try {
  for (const folder of folders.map((folder) => resolve(folder))) {
    console.error(`reading ${basename(folder)}`);
    compare_damaged(folder, compare_whole(folder));
  }
} finally {
  rmSync(work, { recursive: true });
}
