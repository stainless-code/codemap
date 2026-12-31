/**
 * Compares what codemap reads in Rust files with what `syn` reads.
 *
 *   bun rust/crates/codemap_rust/judge/compare.ts <codemap> <folder>...
 *
 * Each folder is read as it is, and then once more with one mistake in each file, as
 * an edit leaves it. Writes only into the temp folder.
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
import { dirname, join, resolve } from "node:path";

interface Row {
  file: string;
  kind: string;
  name: string;
  start: number;
  end: number;
}

const NAMED =
  "function method struct enum union trait type const static macro module property variant";

const SQL = `
  SELECT file_path, kind, COALESCE(parent_name || '.', '') || name, line_start, line_end FROM symbols
  UNION ALL SELECT file_path, 'exported', name, name_line, 0
  FROM symbols WHERE is_exported AND kind IN ('function', 'method')
  UNION ALL SELECT DISTINCT i.file_path, 'import', i.source, i.line_number, 0
  FROM import_specifiers s JOIN imports i ON i.id = s.import_id
  UNION ALL SELECT file_path, 'mod', source, line_number, 0 FROM imports WHERE kind = 'mod'
  UNION ALL SELECT n.path, 'call', c.callee_name, c.line_start, 0
  FROM calls c JOIN file_numbers n ON n.id = c.file
  UNION ALL SELECT file_path, 'parameter', owner_name || ' ' || name, line_start, 0 FROM function_params
  UNION ALL SELECT child_file_path, relation, child_name || ' ' || base_simple_name, 0, 0
  FROM type_heritage WHERE relation = 'implements'
  UNION ALL SELECT file_path, 'attribute', name, line, 0 FROM decorators
  UNION ALL SELECT DISTINCT file_path, 'broken', '', 0, 0 FROM parse_errors`;

const work = mkdtempSync(join(tmpdir(), "codemap-rust-judge-"));

function run(program: string, args: string[], cwd?: string): string {
  const options = { cwd, encoding: "utf8", maxBuffer: 2 ** 31 } as const;
  const { status, stdout, stderr } = spawnSync(program, args, options);
  if (status !== 0) throw new Error(`${program} ${args.join(" ")}\n${stderr}`);
  return stdout;
}

/** Codemap has whole paths, `self.core.find` and `mod inner::lines`. */
function last_name({ kind, name }: Row): string {
  if (kind === "call") return name.split(/\.|::/).pop()!;
  if (kind === "mod") return name.split(/ |::/).pop()!;
  if (kind === "attribute") return name.replaceAll(" ", "");
  return kind === "parameter" ? name.replaceAll(/(?<= .*)\s/g, "") : name;
}

function to_rows(values: unknown[][]): Row[] {
  return values.map(([file, kind, name, start, end]) => {
    const row: Row = {
      file: String(file),
      kind: String(kind),
      name: String(name),
      start: Number(start),
      end: Number(end),
    };
    return { ...row, name: last_name(row) };
  });
}

const by_syn = (folder: string) =>
  to_rows(
    run(judge, [folder])
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split("\t")),
  );

function by_codemap(folder: string): Row[] {
  const state = mkdtempSync(join(work, "state-"));
  writeFileSync(
    join(state, "config.json"),
    '{ "rust": true, "include": ["**/*.rs"] }',
  );
  run(codemap, ["--root", folder, "--state-dir", state, "--full"]);
  const db = new Database(join(state, "index.db"));
  const rows = to_rows(db.query(SQL).values());
  db.close();
  rmSync(state, { recursive: true });
  return rows;
}

const key = ({ file, kind, name, start, end }: Row) =>
  `${file}:${start}${end ? `-${end}` : ""} ${kind} ${name}`;

/** What only the first one has. */
function without(all: Row[], other: Row[]): Row[] {
  const left = new Map<string, number>();
  for (const row of other) left.set(key(row), (left.get(key(row)) ?? 0) + 1);
  return all.filter((row) => {
    const others = left.get(key(row)) ?? 0;
    left.set(key(row), others - 1);
    return others <= 0;
  });
}

function report(title: string, items: string[]) {
  console.log(`  ${title}: ${items.length}`);
  for (const item of items.slice(0, 15)) console.log(`    ${item}`);
}

const files_of = (rows: Row[], kind: string) =>
  new Set(rows.filter((row) => row.kind === kind).map((row) => row.file));

function compare_whole(folder: string): Row[] {
  const [syn, all] = [by_syn(folder), by_codemap(folder)];
  const known = files_of(syn, "broken");
  const files = new Set(syn.map((row) => row.file));
  // Codemap also reads macros that hold neither items nor values for `syn`.
  const macros = Map.groupBy(
    syn.filter((row) => row.kind === "macro body"),
    (row) => row.file,
  );
  const is_in_macro = (row: Row) =>
    macros
      .get(row.file)
      ?.some((one) => one.start <= row.start && row.start <= one.end);
  const judged = syn.filter(
    (row) => !known.has(row.file) && row.kind !== "macro body",
  );
  const ours = all.filter((row) => files.has(row.file) && !known.has(row.file));
  console.log(`${folder}: ${judged.length} things, ${known.size} broken files`);
  report("missing", without(judged, ours).map(key));
  const extra = without(ours, judged).filter((row) => !is_in_macro(row));
  report("made up", extra.map(key));
  return syn;
}

/** Always the same places, so that two versions can be compared. */
function random(seed: number) {
  return () => {
    seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
    return seed / 2 ** 31;
  };
}

const DAMAGES = ["{", "}", "(", ")", '"', ";", "half a line", "words too many"];

/** Takes away a sign or half a line, or puts words where none can stand. */
function damage(text: string, at: number, sign: string): string | undefined {
  if (sign === "half a line")
    return text.slice(0, at) + text.slice(text.indexOf("\n", at));
  if (sign === "words too many") {
    const line = text.indexOf("\n    ", at);
    return line < 0
      ? undefined
      : `${text.slice(0, line + 5)}foo bar ${text.slice(line + 5)}`;
  }
  const found = text.indexOf(sign, at);
  return found < 0 ? undefined : text.slice(0, found) + text.slice(found + 1);
}

function compare_damaged(folder: string, before: Row[]) {
  const next = random(7);
  const damaged = mkdtempSync(join(work, "damaged-"));
  const kinds = new Set(NAMED.split(" "));
  const names = (rows: Row[]) =>
    new Map(
      [...Map.groupBy(rows, (row) => row.file)].map(([file, all]) => [
        file,
        new Set(
          all.filter((row) => kinds.has(row.kind)).map((row) => row.name),
        ),
      ]),
    );
  const [known, wanted] = [files_of(before, "broken"), names(before)];
  const damages = new Map<string, string>();
  for (const file of wanted.keys()) {
    const text = readFileSync(join(folder, file), "utf8");
    const sign = DAMAGES[Math.floor(next() * DAMAGES.length)]!;
    const at = Math.floor(next() * text.length);
    const changed = known.has(file) ? undefined : damage(text, at, sign);
    if (changed === undefined) continue;
    damages.set(
      file,
      `${file}:${text.slice(0, at).split("\n").length} ${sign}`,
    );
    mkdirSync(dirname(join(damaged, file)), { recursive: true });
    writeFileSync(join(damaged, file), changed);
  }
  const ours = by_codemap(damaged);
  const [broken, said] = [
    files_of(by_syn(damaged), "broken"),
    files_of(ours, "broken"),
  ];
  const found = names(ours);
  const [lost, made_up]: [string[], string[]] = [[], []];
  let all = 0;
  for (const file of broken) {
    const [expected, has] = [wanted.get(file)!, found.get(file) ?? new Set()];
    all += expected.size;
    for (const name of expected)
      if (!has.has(name)) lost.push(`${file} ${name}`);
    for (const name of has)
      if (!expected.has(name)) made_up.push(`${file} ${name}`);
  }
  console.log(
    `${folder}, damaged: ${all} names in ${broken.size} broken files`,
  );
  report("lost", lost);
  report("made up", made_up);
  report(
    "broken files that don't say so",
    [...broken]
      .filter((file) => !said.has(file))
      .map((file) => damages.get(file)!),
  );
  rmSync(damaged, { recursive: true });
}

const [program, ...folders] = process.argv.slice(2);
if (!program || folders.length === 0) {
  console.error(
    "bun rust/crates/codemap_rust/judge/compare.ts <codemap> <folder>...",
  );
  process.exit(1);
}
const codemap = resolve(program);
const judge = join(work, "target/release/judge");
try {
  const source = join(work, "source");
  cpSync(import.meta.dir, source, { recursive: true });
  const target = ["--target-dir", join(work, "target")];
  run("cargo", ["build", "--release", "--quiet", ...target], source);
  for (const folder of folders.map((folder) => resolve(folder)))
    compare_damaged(folder, compare_whole(folder));
} finally {
  rmSync(work, { recursive: true });
}
