/**
 * Compares what codemap reads in the files of a language with what its own parser reads.
 *
 *   bun rust/crates/codemap_structure/judge/compare.ts <codemap> <language> <folder>...
 *
 * A judge prints a line with tabs for each thing: kind, file, what it is in, name,
 * first line, last line, and for functions the parameters and the ways through them.
 * A call has only its name and the number of its arguments, and `errors` only the file.
 */
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const JUDGES: Record<string, string[]> = {
  java: [
    "java",
    "--add-exports=jdk.compiler/com.sun.source.util=ALL-UNNAMED",
    join(import.meta.dir, "Judge.java"),
  ],
};

const SQL = `
  SELECT s.kind, s.file_path, COALESCE(s.parent_name, ''), s.name, s.line_start, s.line_end,
         CASE WHEN s.kind NOT IN ('method', 'function') THEN ''
              WHEN s.body_line_count IS NULL THEN '-'
              ELSE s.param_count || ' ' || CAST(s.complexity AS INTEGER) END
  FROM symbols s JOIN files f ON f.path = s.file_path WHERE f.language = ?1
  UNION ALL
  SELECT 'call', n.path, CASE c.caller_name WHEN '<module>' THEN '' ELSE c.caller_name END,
         c.callee_name, c.args_count, NULL, NULL
  FROM calls c JOIN file_numbers n ON n.id = c.file JOIN files f ON f.path = n.path
  WHERE f.language = ?1
  UNION ALL
  SELECT DISTINCT 'errors', e.file_path, NULL, NULL, NULL, NULL, NULL
  FROM parse_errors e JOIN files f ON f.path = e.file_path WHERE f.language = ?1`;

const work = mkdtempSync(join(tmpdir(), "codemap-judge-"));

function run(program: string, args: string[]): string {
  const { status, stdout, stderr } = spawnSync(program, args, {
    encoding: "utf8",
    maxBuffer: 2 ** 31,
  });
  if (status !== 0) throw new Error(`${program} ${args.join(" ")}\n${stderr}`);
  return stdout;
}

function by_codemap(folder: string): string[] {
  const state = mkdtempSync(join(work, "state-"));
  writeFileSync(
    join(state, "config.json"),
    '{ "moreLanguages": true, "excludeDirNames": [] }',
  );
  run(codemap, ["--root", folder, "--state-dir", state]);
  const db = new Database(join(state, "index.db"));
  const rows = db.query(SQL).values(language) as unknown[][];
  db.close();
  return rows.map((row) => {
    const shown = row.filter((value) => value !== null).map(String);
    if (shown[0] === "call") shown[3] = shown[3]!.split(".").pop()!;
    return shown.join("\t");
  });
}

/** What only the first one has, as often as it has it more. */
function without(all: string[], others: string[]): string[] {
  const left = new Map<string, number>();
  for (const line of others) left.set(line, (left.get(line) ?? 0) + 1);
  return all.filter((line) => {
    const count = left.get(line) ?? 0;
    left.set(line, count - 1);
    return count <= 0;
  });
}

function report(title: string, lines: string[]) {
  const kinds = Object.groupBy(lines, (line) => line.split("\t")[0]!);
  const counts = Object.entries(kinds).map(
    ([kind, of_kind]) => `${of_kind!.length} ${kind}`,
  );
  console.log(`  ${title}: ${counts.join(", ") || "nothing"}`);
  for (const of_kind of Object.values(kinds))
    for (const line of of_kind!.slice(0, shown))
      console.log(`    ${line.replaceAll("\t", " ")}`);
}

const [program, language, ...folders] = process.argv.slice(2);
const judge = JUDGES[language ?? ""];
if (!program || !judge || folders.length === 0) {
  console.error(
    `bun rust/crates/codemap_structure/judge/compare.ts <codemap> <${Object.keys(JUDGES).join("|")}> <folder>...`,
  );
  process.exit(1);
}
const codemap = resolve(program);
const shown = Number(process.env.SHOWN ?? 5);
try {
  for (const folder of folders.map((folder) => resolve(folder))) {
    const [command, ...args] = judge;
    const theirs = run(command!, [...args, folder])
      .split("\n")
      .filter(Boolean);
    const ours = by_codemap(folder);
    const file_of = (line: string) => line.split("\t")[1]!;
    const is_error = (line: string) => line.startsWith("errors\t");
    const files = (lines: string[]) =>
      new Set(lines.filter(is_error).map(file_of));
    const [broken, unread] = [files(theirs), files(ours)];
    const read = (line: string) =>
      !is_error(line) && !broken.has(file_of(line));
    const judged = theirs.filter(read);
    console.log(
      `${folder}: ${judged.length} things in ${new Set(judged.map(file_of)).size} files, ${broken.size} that the judge can't read`,
    );
    report("missing", without(judged, ours));
    report("made up", without(ours.filter(read), judged));
    const only_here = [...unread].filter((file) => !broken.has(file));
    console.log(
      `  with errors only for codemap: ${only_here.length} ${only_here.slice(0, shown).join(" ")}`,
    );
  }
} finally {
  rmSync(work, { recursive: true });
}
