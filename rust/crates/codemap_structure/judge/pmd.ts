/**
 * Compares the complexity of methods with what PMD says.
 *
 *   bun rust/crates/codemap_structure/judge/pmd.ts <index.db> <pmd.csv> <name of the folder>
 *
 * The csv is from `pmd check -d <folder> -R <rules> -f csv -r <pmd.csv>`, where the rules
 * have CyclomaticComplexity with methodReportLevel 1 and CognitiveComplexity with
 * reportLevel 1. PMD also counts each `throw`, and no classes without a name.
 */
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";

const SQL = `
  SELECT file_path || ':' || name_line || ' ' || name, complexity, cognitive_complexity
  FROM symbols WHERE complexity IS NOT NULL`;
const LINE =
  /^"\d+","[^"]*","([^"]*)","\d+","(\d+)","The (?:method|constructor) '([^(']+)\(.*' has a (cyclomatic|cognitive) complexity of (\d+)/;

const [index, csv, folder] = process.argv.slice(2);
if (!index || !csv || !folder) {
  console.error(
    "bun rust/crates/codemap_structure/judge/pmd.ts <index.db> <pmd.csv> <name of the folder>",
  );
  process.exit(1);
}

const db = new Database(index, { readonly: true });
const rows = db.query(SQL).values() as [string, number, number][];
const ours = {
  cyclomatic: new Map(rows.map(([method, ways]) => [method, ways])),
  cognitive: new Map(rows.map(([method, , effort]) => [method, effort])),
};
const same = { cyclomatic: 0, cognitive: 0 };
const others: Record<keyof typeof ours, string[]> = {
  cyclomatic: [],
  cognitive: [],
};
for (const line of readFileSync(csv, "utf8").split("\n")) {
  const found = LINE.exec(line);
  if (!found) continue;
  const [, file, at, name, which, value] = found;
  const kind = which as keyof typeof ours;
  const path = file!.slice(file!.indexOf(`/${folder}/`) + folder.length + 2);
  const method = `${path}:${at} ${name}`;
  const own = ours[kind].get(method);
  // One without a body has no number here.
  if (own === undefined) continue;
  if (own === Number(value)) same[kind] += 1;
  else others[kind].push(`${method}: PMD ${value}, codemap ${own}`);
}
for (const kind of ["cyclomatic", "cognitive"] as const) {
  console.log(
    `${kind}: ${same[kind]} the same, ${others[kind].length} different`,
  );
  for (const line of others[kind].slice(0, 12)) console.log(`  ${line}`);
}
