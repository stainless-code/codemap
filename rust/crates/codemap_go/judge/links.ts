/**
 * Compares what codemap links in Go with what Go's type checker says: every call, who
 * implements which interface, and which functions nobody uses.
 *
 *   bun links.ts <program> <project> <facts.jsonl> [examples]
 *
 * README.md says how to get the facts.
 */
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

interface Definition {
  At: string;
  Name: string;
  Kind: string;
  Recv: string;
  Pkg: string;
  Exported: boolean;
}

const [program, project, facts, examples = "5"] = process.argv.slice(2);
if (!program || !project || !facts) {
  console.error(
    "Usage: bun links.ts <program> <project> <facts.jsonl> [examples]",
  );
  process.exit(1);
}
const state = mkdtempSync(join(tmpdir(), "codemap-go-links-"));
process.on("exit", () => rmSync(state, { recursive: true, force: true }));
writeFileSync(join(state, "config.json"), '{"go":true}');
const env = { ...process.env, CODEMAP_STATE_DIR: state };

function run(...args: string[]): string {
  const command = [resolve(program!), "--root", resolve(project!), ...args];
  const { stdout, stderr, success } = Bun.spawnSync(command, { env });
  if (!success) throw new Error(stderr.toString());
  return stdout.toString();
}

/** `a/b.go:7:3` without the column. */
const lineOf = (at: string) => at.slice(0, at.lastIndexOf(":"));
const fileOf = (at: string) => lineOf(lineOf(at));
const add = (all: Map<string, Set<string>>, key: string, value: string) => {
  const known = all.get(key);
  if (known) known.add(value);
  else all.set(key, new Set([value]));
};

const definitions = new Map<string, Definition>();
const files = new Set<string>();
const used = new Set<string>();
const uses: { Of: string; In: string; Line: number; Kind: string }[] = [];
const wantedPairs = new Set<string>();
for (const line of readFileSync(facts, "utf8").split("\n")) {
  if (!line) continue;
  const fact = JSON.parse(line);
  if (fact.T === "def") definitions.set(fact.At, fact);
  else if (fact.T === "pkg")
    fact.Files.forEach((file: string) => files.add(file));
  else if (fact.T === "impl")
    wantedPairs.add(`${lineOf(fact.Of)} -> ${lineOf(fact.Iface)}`);
  else if (fact.T === "use") {
    uses.push(fact);
    used.add(fact.Of);
  }
}

/** The same function or method for another system stands in another file. */
const versionKey = (one: Definition) =>
  [dirname(fileOf(one.At)), one.Pkg, one.Recv, one.Name].join(" ");
const versions = new Map<string, Set<string>>();
for (const one of definitions.values())
  add(versions, versionKey(one), lineOf(one.At));

/** Where Go says that the calls of a name in a line lead. */
const called = new Map<string, Set<string>>();
const otherwise = new Map<string, Set<string>>();
for (const { Of, In, Line, Kind } of uses) {
  const one = definitions.get(Of);
  if (Kind === "local") add(otherwise, `${In}:${Line}`, lineOf(Of));
  else if (one && Kind === "call")
    for (const place of versions.get(versionKey(one))!)
      add(called, `${In}:${Line} ${one.Name}`, place);
  else if (one) add(otherwise, `${In}:${Line}`, lineOf(Of));
}

run("--full");
const db = new Database(join(state, "index.db"), { readonly: true });
const wrong: string[] = [];
const missing: string[] = [];
let right = 0;
const calls = db
  .query<
    {
      file: string;
      line: number;
      callee: string;
      kind: string | null;
      place: string | null;
    },
    []
  >(
    `SELECT f.path AS file, c.line_start AS line, c.callee_name AS callee,
            c.callee_resolution_kind AS kind, s.file_path || ':' || s.name_line AS place
     FROM calls c JOIN file_numbers f ON f.id = c.file
     LEFT JOIN symbols s ON s.id = c.callee_symbol_id ORDER BY s.id IS NULL`,
  )
  .all();
const answered = new Set<string>();
for (const { file, line, callee, kind, place } of calls) {
  if (!files.has(file)) continue;
  const name = callee.slice(callee.lastIndexOf(".") + 1);
  const key = `${file}:${line} ${name}`;
  const wanted = called.get(key);
  // A version for a system that the judge wasn't asked about.
  const isUnseen = place && wanted && !files.has(lineOf(place));
  if (place && (wanted?.has(place) || isUnseen)) {
    right++;
    answered.add(key);
  } else if (place) {
    // A conversion, or a variable with a function in it.
    if (!otherwise.get(`${file}:${line}`)?.has(place))
      wrong.push(`${file}:${line} ${callee} -> ${place}`);
  } else if (wanted && !answered.has(key)) {
    missing.push(`${file}:${line} ${callee} (${kind ?? "nobody knows"})`);
  }
}

function report(
  what: string,
  right: number,
  lists: Record<string, string[]>,
): void {
  const counts = Object.entries(lists).map(
    ([name, list]) => `${name} ${list.length}`,
  );
  console.log(`${what}: right ${right}, ${counts.join(", ")}`);
  for (const [name, list] of Object.entries(lists))
    for (const one of list.slice(0, Number(examples)))
      console.log(`  ${name}: ${one}`);
}

report("calls of own functions", right, { missing, wrong });
const share = (part: number, all: number) =>
  `${((100 * part) / Math.max(1, all)).toFixed(1)} %`;
console.log(
  `  ${share(right, right + missing.length + wrong.length)} right, ${share(wrong.length, right + wrong.length)} of the links wrong`,
);

const pairs = new Set(
  db
    .query<{ one: string; base: string; file: string; other: string }, []>(
      `SELECT s.file_path || ':' || s.name_line AS one, s.file_path AS file,
              b.file_path || ':' || b.name_line AS base, b.file_path AS other
       FROM type_heritage h
       JOIN symbols s ON s.file_path = h.child_file_path AND s.name = h.child_name
         AND s.scope_local_id = 0 AND s.kind IN ('struct', 'type')
       JOIN symbols b ON b.id = h.base_symbol_id
       WHERE h.relation = 'implements'`,
    )
    .all()
    .filter(({ file, other }) => files.has(file) && files.has(other))
    .map(({ one, base }) => `${one} -> ${base}`),
);
report(
  "types that fit an interface",
  [...pairs].filter((pair) => wantedPairs.has(pair)).length,
  {
    missing: [...wantedPairs].filter((pair) => !pairs.has(pair)),
    wrong: [...pairs].filter((pair) => !wantedPairs.has(pair)),
  },
);

/** What `go test` runs isn't unused, and what others can import may be used there. */
const isAskedFor = ({ At, Name, Kind, Exported }: Definition) => {
  const isTest = fileOf(At).endsWith("_test.go");
  const isInternal = `/${fileOf(At)}`.includes("/internal/");
  return (
    Kind === "func" &&
    !["main", "init", "_"].includes(Name) &&
    !(isTest && /^(Test|Benchmark|Fuzz|Example)/.test(Name)) &&
    (!Exported || isInternal || isTest)
  );
};
const usedVersions = new Set(
  [...used].flatMap((at) => {
    const one = definitions.get(at);
    return one ? [versionKey(one)] : [];
  }),
);
const unused = new Set(
  [...definitions.values()]
    .filter((one) => isAskedFor(one) && !usedVersions.has(versionKey(one)))
    .map((one) => `${fileOf(one.At)} ${one.Name}`),
);
const recipe = "exported-functions-without-callers";
const listed = new Set(
  (
    JSON.parse(
      run("query", "--json", "--recipe", recipe, "--params", "row_limit=-1"),
    ) as { file_path: string; name: string }[]
  )
    .filter(({ file_path }) => files.has(file_path))
    .map(({ file_path, name }) => `${file_path} ${name}`),
);
report(
  "functions without a use",
  [...listed].filter((one) => unused.has(one)).length,
  {
    missing: [...unused].filter((one) => !listed.has(one)),
    wrong: [...listed].filter((one) => !unused.has(one)),
  },
);
