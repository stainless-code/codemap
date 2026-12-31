import { Database } from "bun:sqlite";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { CODE, Compiler, makeCopy } from "./compiler";
import { indexFaults } from "./index-check";
import { createRandom, pick } from "./random";

const [project, folder, seed, count, indexEvery = "10"] = process.argv.slice(2);
if (!project || !folder || !seed || !count) {
  console.error(
    `Usage: bun tasks/symbols.ts <project> <own folder> <seed> <count> [<compare the index every n moves>]

Moves random declarations to other files in a copy of a Git project, and back again.
After each move, TypeScript may have no error that the answer doesn't name. Then the
copy is as before. Exit code 1 if something is wrong.`,
  );
  process.exit(2);
}

const PROGRAM =
  process.env.CODEMAP_PROGRAM ??
  resolve(import.meta.dirname, "../target/fast/codemap");
const MOST_USERS = 30;
mkdirSync(folder, { recursive: true });
const root = join(realpathSync(folder), basename(project));
makeCopy(project, root, PROGRAM);
const strict = { checkJs: true, noUnusedLocals: true, rootDir: root };
const compiler = new Compiler(root, strict);
const random = createRandom(Number(seed));

interface Symbol {
  name: string;
  kind: string;
  file_path: string;
}
interface Answer {
  applied?: boolean;
  error?: string;
  changed: { file_path: string }[];
  left_alone: { file_path: string; line_start: number; reason: string }[];
  conflicts: unknown[];
}

const index = new Database(join(root, ".codemap/index.db"), { readonly: true });
const symbols = index
  .query<Symbol, []>(
    `SELECT DISTINCT name, kind, file_path FROM symbols
     WHERE scope_local_id = 0 AND parent_name IS NULL AND name GLOB '[A-Za-z_$]*'
     ORDER BY file_path, name_line, name`,
  )
  .all()
  .filter((symbol) => CODE.test(symbol.file_path));
const usersOf = new Map<string, string[]>();
for (const [module, user] of index
  .query<[string, string], []>(
    `SELECT resolved_path, file_path FROM imports WHERE resolved_path IS NOT NULL
     UNION SELECT re_export_resolved_path, file_path FROM exports
       WHERE re_export_resolved_path IS NOT NULL
     UNION SELECT e.re_export_resolved_path, i.file_path FROM imports i
       JOIN exports e ON e.file_path = i.resolved_path
       WHERE e.re_export_resolved_path IS NOT NULL
     ORDER BY 1, 2`,
  )
  .values() as [string, string][])
  usersOf.set(module, [...(usersOf.get(module) ?? []), user]);
index.close();
const files = [...new Set(symbols.map(({ file_path }) => file_path))];

function restore(): void {
  execFileSync("git", ["reset", "-q", "--hard"], { cwd: root });
  execFileSync("git", ["clean", "-qfd", "-e", ".codemap"], { cwd: root });
}

function move(from: string, to: string, ...more: string[]): Answer {
  const args = ["move", from, to, "--yes", "--json", ...more];
  const { stdout, stderr } = spawnSync(PROGRAM, args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 2 ** 28,
  });
  try {
    return JSON.parse(stdout) as Answer;
  } catch {
    throw new Error(`codemap ${args.join(" ")}\n${stdout}${stderr}`);
  }
}

const errorsIn = (paths: readonly string[]): Map<string, string[]> =>
  compiler.errorsIn(
    new Map(paths.map((file) => [file, compiler.optionsFor(file)])),
  );

/**
 * An import that TypeScript refused before has another name now, and it writes long
 * types in another order.
 */
function kindOf(error: string): string {
  const [, code, ...words] = error.split(" ");
  if (/^TS(?:1479|2305|2307|2835|5097|7016)$/.test(code!)) return code!;
  // Whether it says "Did you mean", too, depends on the names around.
  if (/^TS(?:2304|2552)$/.test(code!)) return `name ${words[3]}`;
  return [
    code,
    ...words
      .join(" ")
      .match(/[\w$]+/g)!
      .toSorted(),
  ].join(" ");
}

const placeOf = (error: string): string =>
  error.split(" ").slice(0, 2).join(" ");
const LOST = / TS(?:1479|2307) /;
/** The settings that say how JSX is compiled are in a package. */
const NOT_INSTALLED = / TS6142 /;
let faults = 0;
function fault(what: string, lines: readonly string[]): void {
  faults++;
  console.log(`WRONG ${what}`);
  for (const line of lines.slice(0, 8)) console.log(`  ${line.slice(0, 300)}`);
  if (lines.length > 8) console.log(`  … ${lines.length - 8} more`);
}

const counts = { moved: 0, refused: 0, circles: 0, back: 0, keptExport: 0 };
const refusals = new Map<string, number>();
const reasonsBack: string[] = [];
const reasonOf = (error: string): string =>
  error
    .replaceAll(/"[^"]*"|`[^`]*`/g, "TEXT")
    .replaceAll(/[^\s]*[/.#:][^\s]*/g, "PLACE")
    .slice(0, 100);

for (let done = 0; done < Number(count); done++) {
  const { name, kind, file_path: file } = pick(random, symbols);
  const isNew = random(2) === 0;
  const ending = /(?:\.d)?\.[cm]?[jt]sx?$/.exec(file)![0];
  const near = random(3) > 0 ? file : pick(random, files);
  const others = files.filter(
    (other) => other !== file && other.endsWith(ending),
  );
  if (!isNew && others.length === 0) continue;
  const neighbours = others.filter((other) => dirname(other) === dirname(near));
  const to = isNew
    ? join(dirname(near), `moved${random(1000)}${ending}`)
    : pick(random, neighbours.length > 0 ? neighbours : others);
  let from = `${file}#${name}`;
  let answer = move(from, to);
  const together = /Move them together: codemap move (\S+)/.exec(
    answer.error ?? "",
  );
  if (together) {
    from = together[1]!;
    answer = move(from, to);
  }
  const options: string[] = [];
  if (answer.error?.includes("With --keep-export")) {
    options.push("--keep-export");
    counts.keptExport++;
    answer = move(from, to, ...options);
  }
  const what = `${kind}: codemap move ${[from, to, ...options].join(" ")}`;
  if (answer.error || !answer.applied) {
    counts.refused++;
    const reason = reasonOf(answer.error ?? JSON.stringify(answer.conflicts));
    refusals.set(reason, (refusals.get(reason) ?? 0) + 1);
    if (process.env.SHOW) console.log(`refused ${what}\n  ${answer.error}`);
    continue;
  }
  counts.moved++;
  counts.circles += answer.left_alone.filter(({ reason }) =>
    reason.includes("in a circle"),
  ).length;
  const users = [...(usersOf.get(file) ?? []), ...(usersOf.get(to) ?? [])];
  const changed = answer.changed.map((change) => change.file_path);
  const checked = [
    ...new Set([file, to, ...changed.slice(0, MOST_USERS), ...users]),
  ]
    .filter((path) => CODE.test(path))
    .slice(0, MOST_USERS);

  const unstaged = checked.filter((path) => path !== to || !isNew);
  if (counts.moved % Number(indexEvery) === 0) {
    const wrong = indexFaults(root, PROGRAM);
    if (wrong.length > 0) fault(`the index after ${what}`, wrong);
  }
  const after = errorsIn(checked);
  const back = move(to + from.slice(from.indexOf("#")), file, ...options);
  const afterBack = back.applied ? errorsIn(checked) : undefined;
  if (afterBack) counts.back++;
  else reasonsBack.push(reasonOf(back.error ?? JSON.stringify(back.conflicts)));
  restore();
  const before = errorsIn(unstaged);
  const newErrors = (
    now: ReadonlyMap<string, string[]>,
    ...answers: readonly Answer[]
  ): string[] => {
    const named = new Set(
      answers
        .flatMap(({ left_alone }) => left_alone)
        .filter(({ reason }) => /package/.test(reason))
        .map((place) => place.file_path),
    );
    return [...now].flatMap(([path, errors]) => {
      // The moved code brings its own errors along.
      const old = [...(before.get(path) ?? []), ...(before.get(file) ?? [])];
      const known = new Set(old.map(kindOf));
      // The compiler may write the same error in other words.
      const places = new Set(
        changed.includes(path) ? [] : (before.get(path) ?? []).map(placeOf),
      );
      // An import that leads nowhere makes more errors behind it.
      if (named.has(path) && errors.some((error) => LOST.test(error)))
        return [];
      return errors
        .filter((error) => !NOT_INSTALLED.test(error))
        .filter((error) => !known.has(kindOf(error)))
        .filter((error) => !places.has(placeOf(error)))
        .map((error) => `${path}:${error}`);
    });
  };
  const fresh = newErrors(after, answer);
  const freshBack = afterBack ? newErrors(afterBack, answer, back) : [];
  if (fresh.length === 0 && freshBack.length > 0)
    fault(`back: ${what}`, freshBack);
  if (fresh.length > 0) fault(what, fresh);
}
console.log(JSON.stringify({ ...counts, faults }));
for (const reason of reasonsBack) console.log(`no way back: ${reason}`);
for (const [reason, times] of [...refusals].sort((a, b) => b[1] - a[1]))
  console.log(`${times} ${reason}`);
process.exit(faults > 0 ? 1 : 0);
