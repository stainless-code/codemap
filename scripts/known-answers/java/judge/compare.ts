/**
 * Compares all links of a project in Java with javac's analysis, wrong ones and missing
 * ones apart:
 *
 *   bun scripts/known-answers/java/judge/compare.ts <index.db> <links.txt>
 *
 * `links.txt` is from `Links.java`. Only files that both have read count.
 */
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";

const [index, links] = process.argv.slice(2);
if (!index || !links) {
  console.error(
    "bun scripts/known-answers/java/judge/compare.ts <index.db> <links.txt>",
  );
  process.exit(1);
}
const SHOWN = Number(process.env.SHOWN ?? 8);
const db = new Database(index, { readonly: true });
const rows = (sql: string) =>
  db
    .query(sql)
    .values()
    .map((row) => row.join(" "));
const facts = readFileSync(links, "utf8")
  .split("\n")
  .filter(Boolean)
  .map((line) => line.split("\t"));
const judged = new Set(
  facts.filter(([kind]) => kind === "type").map(([, file]) => file!),
);
const known = new Set(rows("SELECT path FROM files WHERE language = 'java'"));

function compare(title: string, ours: string[], theirs: string[]) {
  const both = (link: string) =>
    link
      .split(" ")
      .filter((part) => part.endsWith(".java"))
      .every((file) => judged.has(file) && known.has(file));
  // A link into a file that the judge hasn't read, such as another copy of a module, is wrong.
  const own = new Set(ours.filter((link) => judged.has(link.split(" ")[0]!)));
  const right = new Set(theirs.filter(both));
  const wrong = [...own].filter((link) => !right.has(link));
  const missing = [...right].filter((link) => !own.has(link));
  const share = (part: number, all: number) =>
    `${((100 * part) / Math.max(all, 1)).toFixed(2)} %`;
  console.log(
    `${title}: ${own.size - wrong.length} right, ${wrong.length} wrong (${share(wrong.length, own.size)}), ${missing.length} missing (${share(missing.length, right.size)})`,
  );
  for (const link of wrong.slice(0, SHOWN)) console.log(`  wrong: ${link}`);
  for (const link of missing.slice(0, SHOWN)) console.log(`  missing: ${link}`);
}

compare(
  "files that use another",
  rows("SELECT from_path, to_path FROM dependencies"),
  facts
    .filter(([kind]) => kind === "uses")
    .map(([, from, to]) => `${from} ${to}`),
);
compare(
  "bases",
  rows(
    "SELECT child_file_path, child_name, base_file_path, base_simple_name FROM type_heritage WHERE base_file_path IS NOT NULL",
  ),
  facts
    .filter(([kind]) => kind === "base")
    .map(([, file, type, base, name]) => `${file} ${type} ${base} ${name}`),
);
const written = new Set(
  facts
    .filter(([kind]) => kind === "method")
    .map(([, file, line, name]) => `${file} ${name} ${line}`),
);
const calls = facts.filter(([kind]) => kind === "call");
/** A constructor that nobody has written, and that of `new Base() { … }`, stand for the type. */
const theirCalls = calls.map(([, file, line, , target, name, at]) => {
  const [type, method] = name!.split(".");
  const isOfType = type === method && !written.has(`${target} ${name} ${at}`);
  return `${file} ${line} ${target} ${name} ${isOfType ? "type" : at}`;
});
const theirs = new Set(theirCalls);
// Without the type of an argument, the judge can't choose between overloads.
const undecided = new Set(
  facts
    .filter(([kind]) => kind === "unknown")
    .map(
      ([, file, line, , name]) => `${file} ${line} ${name!.split(".").at(-1)}`,
    ),
);
const isDecided = (link: string) => {
  const [file, line, , name] = link.split(" ");
  return !undecided.has(`${file} ${line} ${name!.split(".").at(-1)}`);
};
compare(
  "calls",
  rows(
    `SELECT n.path, c.line_start, s.file_path, COALESCE(s.parent_name || '.', '') || s.name, s.line_start
     FROM calls c JOIN file_numbers n ON n.id = c.file JOIN symbols s ON s.id = c.callee_symbol_id
     -- The judge has no place for what a record has without a word about it.
     WHERE n.path LIKE '%.java' AND s.kind <> 'property'`,
  )
    .map(asJudged)
    .filter(isDecided),
  theirCalls,
);

function asJudged(link: string): string {
  const [file, line, target, name, at] = link.split(" ");
  const last = name!.split(".").at(-1)!;
  const ofType = [file, line, target, `${last}.${last}`, "type"].join(" ");
  return /^[A-Z]/.test(last) && (theirs.has(ofType) || !name!.includes("."))
    ? ofType
    : [file, line, target, name, at].join(" ");
}

// Codemap says the type and the name, and the judge which of the overloads it is.
const withoutLine = (link: string) => link.split(" ").slice(0, 4).join(" ");
const typesOfCalls = new Set(
  calls.map(
    ([, file, line, , target, name]) => `${file} ${line} ${target} ${name}`,
  ),
);
const several = rows(
  `SELECT n.path, c.line_start, s.file_path, s.name || '.' || replace(c.callee_name, rtrim(c.callee_name, replace(c.callee_name, '.', '')), '')
   FROM calls c JOIN file_numbers n ON n.id = c.file JOIN symbols s ON s.id = c.receiver_symbol_id
   WHERE n.path LIKE '%.java' AND c.callee_symbol_id IS NULL`,
).filter((link) => judged.has(link.split(" ")[0]!) && isDecided(`${link} 0`));
const elsewhere = [...new Set(several.map(withoutLine))].filter(
  (link) => !typesOfCalls.has(link),
);
console.log(
  `one of several overloads: ${new Set(several).size - elsewhere.length} of the right type, ${elsewhere.length} of another one`,
);
for (const link of elsewhere.slice(0, SHOWN))
  console.log(`  elsewhere: ${link}`);

compare(
  "methods as values",
  rows(
    `SELECT n.path, r.line_start, s.file_path, COALESCE(s.parent_name || '.', '') || s.name, s.line_start
     FROM "references" r JOIN file_numbers n ON n.id = r.file
     JOIN bindings b ON b.reference_id = r.id JOIN symbols s ON s.id = b.resolved_symbol_id
     WHERE n.path LIKE '%.java' AND r.receiver_type IS NOT NULL`,
  ),
  facts
    .filter(
      ([kind, , , , , name]) =>
        kind === "reference" && name!.split(".")[0] !== name!.split(".")[1],
    )
    .map(
      ([, file, line, , target, name, at]) =>
        `${file} ${line} ${target} ${name} ${at}`,
    ),
);

/** What the index says about the calls that lead into the project. */
const said = new Map<string, Set<string>>();
for (const row of db
  .query(
    `SELECT n.path || ' ' || c.line_start || ' ' || c.callee_name AS place,
       CASE WHEN c.callee_symbol_id IS NOT NULL THEN 'linked'
         WHEN c.callee_resolution_kind = 'library' THEN 'said to be of a library'
         WHEN c.receiver_symbol_id IS NOT NULL THEN 'one of several'
         ELSE 'open' END AS state
     FROM calls c JOIN file_numbers n ON n.id = c.file WHERE n.path LIKE '%.java'`,
  )
  .all() as { place: string; state: string }[]) {
  const [file, line, callee] = row.place.split(" ");
  const key = `${file} ${line} ${callee!.split(".").at(-1)}`;
  said.set(key, (said.get(key) ?? new Set()).add(row.state));
}
const states: Record<string, string[]> = {};
for (const [, file, line, , , name] of calls) {
  if (!known.has(file!)) continue;
  const place = `${file} ${line} ${name!.split(".").at(-1)}`;
  const state = [...(said.get(place) ?? ["not a call"])].sort().join(" and ");
  (states[state] ??= []).push(place);
}
for (const [state, places] of Object.entries(states).sort())
  console.log(`  ${places.length} ${state}`);
if (process.env.STATE)
  for (const place of (states[process.env.STATE] ?? []).slice(0, SHOWN))
    console.log(`    ${place}`);
