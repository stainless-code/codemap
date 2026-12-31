import { Database } from "bun:sqlite";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, join, resolve } from "node:path";

import { CODE, Compiler, makeCopy } from "./compiler";
import { createRandom, pick } from "./random";

const [project, folder, seed, count, only] = process.argv.slice(2);
if (!project || !folder || !seed || !count) {
  console.error(
    `Usage: bun tasks/renames-checked.ts <project> <own folder> <seed> <count> [<sort>]

Renames random things in a copy of a Git project, and back again. After each rename,
TypeScript may have no error that the answer doesn't name. The sorts: exported, local,
inner, type, member, private, default. Exit code 1 if something is wrong.`,
  );
  process.exit(2);
}

const PROGRAM =
  process.env.CODEMAP_PROGRAM ??
  resolve(import.meta.dirname, "../target/fast/codemap");
const MOST_FILES = 24;
mkdirSync(folder, { recursive: true });
const root = join(realpathSync(folder), basename(project));
makeCopy(project, root, PROGRAM);
const compiler = new Compiler(root, { checkJs: true });
const random = createRandom(Number(seed));

interface Symbol {
  name: string;
  kind: string;
  file_path: string;
  name_line: number;
}
interface Answer {
  applied?: boolean;
  error?: string;
  files: { file_path: string }[];
  conflicts: unknown[];
  skipped_uses?: { file_path: string; line_start: number; reason?: string }[];
}

const SORTS: Record<string, string> = {
  exported: "is_exported = 1 AND scope_local_id = 0 AND parent_name IS NULL",
  local: "is_exported = 0 AND scope_local_id = 0 AND parent_name IS NULL",
  inner: "scope_local_id > 0 AND parent_name IS NULL",
  type: "kind IN ('type', 'interface', 'enum', 'class') AND parent_name IS NULL",
  member: "parent_name IS NOT NULL",
  private: "kind IN ('method', 'property', 'getter', 'setter', 'param')",
  default: "is_default_export = 1",
};
const linesOf = new Map<string, string[]>();
function isPrivate({ file_path, name_line, name }: Symbol): boolean {
  const lines =
    linesOf.get(file_path) ??
    readFileSync(join(root, file_path), "utf8").split("\n");
  linesOf.set(file_path, lines);
  const before = lines[name_line - 1]!.split(name)[0]!;
  return /#$|\bprivate\b[\w\s]*$/.test(before);
}
const index = new Database(join(root, ".codemap/index.db"), { readonly: true });
const symbols = new Map(
  Object.entries(SORTS).map(([sort, condition]) => [
    sort,
    index
      .query<Symbol, []>(
        `SELECT name, kind, file_path, name_line FROM symbols
         WHERE name GLOB '[A-Za-z_$]*' AND ${condition}
           AND file_path NOT IN (SELECT path FROM other_language_files)
         ORDER BY file_path, name_line, name`,
      )
      .all()
      .filter((symbol) => CODE.test(symbol.file_path))
      .filter((symbol) => sort !== "private" || isPrivate(symbol)),
  ]),
);
index.close();

function git(...args: string[]): string {
  const { stdout } = spawnSync("git", args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 2 ** 28,
  });
  return stdout;
}

function restore(): void {
  execFileSync("git", ["reset", "-q", "--hard"], { cwd: root });
}

function rename(args: readonly string[], mode = "--yes"): Answer {
  const { stdout, stderr } = spawnSync(
    PROGRAM,
    ["rename", ...args, mode, "--json"],
    { cwd: root, encoding: "utf8", maxBuffer: 2 ** 28 },
  );
  try {
    return JSON.parse(stdout) as Answer;
  } catch {
    throw new Error(`codemap rename ${args.join(" ")}\n${stdout}${stderr}`);
  }
}

const filesWith = (name: string): string[] =>
  git("grep", "-lwFz", "-e", name, "--", ".", ":!.codemap")
    .split("\0")
    .filter((file) => CODE.test(file));

const errorsIn = (files: readonly string[]): Map<string, string[]> =>
  compiler.errorsIn(
    new Map(files.map((file) => [file, compiler.optionsFor(file)])),
  );

/** The errors that are new, but for places that the answer names. */
function newErrors(
  before: ReadonlyMap<string, string[]>,
  files: readonly string[],
  named: ReadonlySet<string>,
): string[] {
  const kindOf = (error: string): string =>
    error.split(" ").slice(0, 2).join(" ");
  return [...errorsIn(files)].flatMap(([file, errors]) => {
    const known = new Set((before.get(file) ?? []).map(kindOf));
    return errors
      .filter((error) => !known.has(kindOf(error)))
      .filter((error) => !named.has(`${file}:${error.split(" ")[0]}`))
      .map((error) => `${file}:${error}`);
  });
}

/** A word of a file that has the name, so that the two can clash. */
function wordNear(name: string): string {
  const file = pick(random, filesWith(name));
  const words = readFileSync(join(root, file), "utf8").match(/[A-Za-z_$]\w+/g)!;
  const isUpper = /^[A-Z]/.test(name);
  return pick(
    random,
    words.filter((word) => /^[A-Z]/.test(word) === isUpper),
  );
}

let faults = 0;
function fault(what: string, lines: readonly string[]): void {
  faults++;
  console.log(`WRONG ${what}`);
  for (const line of lines.slice(0, 8)) console.log(`  ${line.slice(0, 300)}`);
  if (lines.length > 8) console.log(`  … ${lines.length - 8} more`);
}

const kinds = {
  renamed: 0,
  refused: 0,
  files: 0,
  named: 0,
  notTheSame: 0,
  noWayBack: 0,
};
const refusals = new Map<string, number>();
const sorts = only ? [only] : Object.keys(SORTS);
for (let done = 0; done < Number(count); done++) {
  const sort = pick(random, sorts);
  const list = symbols.get(sort)!;
  if (list.length === 0) continue;
  const symbol = pick(random, list);
  const isTaken = random(4) === 0;
  const newName = isTaken
    ? wordNear(symbol.name)
    : `${/^[A-Z]/.test(symbol.name) ? "R" : "r"}enamed${random(1000)}`;
  const place = [
    "--define-in",
    symbol.file_path,
    "--define-line",
    String(symbol.name_line),
  ];
  const args = [symbol.name, newName, ...(random(4) === 0 ? [] : place)];
  const what = `${sort} ${symbol.kind}: codemap rename ${args.join(" ")}`;
  if (symbol.name === newName) continue;

  const preview = rename(args, "--dry-run");
  if (preview.error || preview.conflicts.length > 0) {
    kinds.refused++;
    const reason = (preview.error ?? JSON.stringify(preview.conflicts))
      .replaceAll(symbol.name, "OLD")
      .replaceAll(newName, "NEW")
      .replace(/\S*\/\S*/g, "PLACE")
      .slice(0, 110);
    refusals.set(reason, (refusals.get(reason) ?? 0) + 1);
    continue;
  }
  const changed = preview.files.map((file) => file.file_path);
  const files = [...new Set([...changed, ...filesWith(symbol.name)])].slice(
    0,
    Math.max(MOST_FILES, Math.min(changed.length + 8, 60)),
  );
  const before = errorsIn(files);
  const answer = rename(args);
  if (!answer.applied) {
    fault(what, [JSON.stringify(answer)]);
    restore();
    continue;
  }
  const skipped = answer.skipped_uses ?? [];
  kinds.renamed++;
  kinds.files += answer.files.length;
  kinds.named += skipped.length;
  const named = new Set(
    skipped.map((place) => `${place.file_path}:${place.line_start}`),
  );
  // Without a use that the answer names, a private member looks unused.
  const wrong = newErrors(before, files, named).filter(
    (error) => skipped.length === 0 || !/ TS6133 /.test(error),
  );
  if (wrong.length > 0) fault(what, wrong);

  if (args.length > 2 && !isTaken) {
    const back = rename([newName, symbol.name, ...place]);
    if (back.error?.includes("is already used at")) {
      // Others had the old name as well, and it is there for all files.
      kinds.noWayBack++;
    } else if (!back.applied) {
      fault(`back: ${what}`, [JSON.stringify(back).slice(0, 300)]);
    } else {
      const lost = newErrors(before, files, named);
      if (lost.length > 0 && wrong.length === 0) fault(`back: ${what}`, lost);
    }
    const changes = git("diff", "-U0", "--", ".", ":!.codemap")
      .split("\n")
      .filter((line) => /^[-+][^-+]/.test(line));
    if (back.applied && changes.length > 0) {
      kinds.notTheSame++;
      console.log(`not the same after ${what} and back:`);
      console.log(changes.slice(0, 4).join("\n").slice(0, 600));
    }
  }
  restore();
}
for (const [reason, times] of refusals) console.log(`${times} × ${reason}`);
console.log(JSON.stringify({ ...kinds, faults }));
process.exit(faults > 0 ? 1 : 0);
