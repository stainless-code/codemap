import { Database } from "bun:sqlite";
import {
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { createRandom, pick } from "./random";

export interface Question {
  args: string[];
  /** Where it is asked, from the top of the project. */
  folder: string;
}

export interface Project {
  files: string[];
  names: string[];
  sources: string[];
}

const RECIPES = join(import.meta.dir, "../../templates/recipes");
const ASKED = 20;

/** What nobody means, and somebody types. */
const ODD = [
  "",
  " ",
  ".",
  "..",
  "/",
  "../outside.ts",
  "/etc/hosts",
  "src/",
  "%",
  "_",
  "*",
  "[",
  "\\",
  "a'b\"c",
  "a.b.c",
  "Store.#save",
  "constructor",
  "__proto__",
  "名前",
  "line\nbreak",
  "x".repeat(5000),
];
const ODD_COMMANDS = [
  "show",
  "impact",
  "explore",
  "affected",
  "search",
  "file",
];

export function readProject(index: string): Project {
  if (!existsSync(index)) return { files: [], names: [], sources: [] };
  using db = new Database(index);
  const all = (sql: string) =>
    db
      .query<{ value: string }, []>(sql)
      .all()
      .map(({ value }) => value);
  return {
    files: all("SELECT path AS value FROM files ORDER BY path"),
    names: all("SELECT DISTINCT name AS value FROM symbols ORDER BY name"),
    sources: all("SELECT DISTINCT source AS value FROM imports ORDER BY 1"),
  };
}

/** What a recipe can't do without. */
function needsOf(recipe: string): string[] {
  const text = readFileSync(join(RECIPES, `${recipe}.md`), "utf8");
  const head = text.split(/^---$/m)[1] ?? "";
  return head
    .split(/^ {2}- name: /m)
    .slice(1)
    .filter((param) => /^ +required: true$/m.test(param))
    .map((param) => param.split("\n")[0]!.trim());
}

export function questionsAbout(
  { files, names, sources }: Project,
  root: string,
  seed: number,
): Question[] {
  const random = createRandom(seed);
  const name = () => (names.length > 0 ? pick(random, names) : "nothing");
  const file = () => (files.length > 0 ? pick(random, files) : "nothing.ts");
  const values: Record<string, () => string> = {
    target: file,
    file_path: file,
    entry: file,
    old_source: () => (sources.length > 0 ? pick(random, sources) : "nothing"),
    new_source: () => "somewhere/else",
    new: () => "somethingElse",
    new_name: () => "somethingElse",
    replacement: () => "somethingElse",
  };
  const top = (...args: string[]): Question => ({ args, folder: "." });
  const maybeJson = () => (random(2) === 0 ? ["--json"] : []);

  const recipes = readdirSync(RECIPES)
    .filter((path) => path.endsWith(".sql"))
    .map((path) => path.slice(0, -4))
    .map((recipe) => {
      const params = needsOf(recipe).map(
        (param) => `${param}=${(values[param] ?? name)()}`,
      );
      const given = params.flatMap((param) => ["--params", param]);
      return top("query", "--json", "--recipe", recipe, ...given);
    });

  const some = Array.from({ length: ASKED }, () => {
    const asked = name();
    // A name of a test or a class can begin like an option.
    const plain = asked.startsWith("-") ? "nothing" : asked;
    const up = random(2) === 0 ? ["--direction", "up"] : [];
    return [
      top("show", plain, ...maybeJson()),
      top("impact", plain, ...up, ...maybeJson()),
      top("explore", plain, ...maybeJson()),
      top("affected", file(), ...maybeJson()),
    ];
  });

  const folder = dirname(file());
  const inside = existsSync(join(root, folder)) ? folder : ".";
  const fromInside = [
    ["context", "--compact"],
    ["show", name().replace(/^-+/, "") || "x"],
    ["impact", name().replace(/^-+/, "") || "x"],
    ["affected", file()],
    ["query", "--json", "--recipe", "files-largest"],
  ].map((args) => ({ args, folder: inside }));

  const traced = [0, 1, 2].map(() =>
    top("trace", "--from", name(), "--to", name()),
  );

  return [
    top("context"),
    top("context", "--compact", "--for", "fix a crash"),
    top("changes"),
    top("changes", "--json"),
    top("changes", "--base", "HEAD~5"),
    top("changes", "--base", "HEAD~5", "--json"),
    top("affected"),
    top("apply", "remove-export-keyword", "--dry-run", "--json"),
    top("apply", "unused-imports", "--dry-run", "--json"),
    top("search", name()),
    top("file", file()),
    ...recipes,
    ...some.flat(),
    ...traced,
    ...fromInside,
  ];
}

/** They don't depend on the project, so one is enough. */
export const oddQuestions = (): Question[] =>
  ODD_COMMANDS.flatMap((command) =>
    ODD.map((asked) => ({ args: [command, asked], folder: "." })),
  );

/** The files that `updates.ts` can edit. */
export const SCRIPT = /\.[cm]?[jt]sx?$/;

/** The same edits for the same seed. Gives the files that it wrote. */
export function editProject(
  { files }: Project,
  root: string,
  seed: number,
): string[] {
  const random = createRandom(seed + 1);
  const code = files.filter((path) => SCRIPT.test(path) || isPython(path));
  if (code.length === 0) return [];
  const [edited, gone, near] = [0, 1, 2].map(() => pick(random, code));
  const text = readFileSync(join(root, edited!), "utf8");
  const more = isPython(edited!)
    ? "\ndef added_by_sweep():\n    return 1\n"
    : "\nexport function addedBySweep() { return 1; }\n";
  writeFileSync(join(root, edited!), `${text}${more}`);
  if (gone !== edited) rmSync(join(root, gone!));
  const added = join(
    dirname(near!),
    isPython(near!) ? "added_by_the_sweep.py" : "added by the sweep.ts",
  );
  const other = isPython(near!)
    ? "also_added = 1\n"
    : "export const alsoAdded = 1;\n";
  writeFileSync(join(root, added), other);
  return [edited!, gone!, added];
}

const isPython = (path: string) => path.endsWith(".py");
