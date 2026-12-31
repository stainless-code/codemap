import { readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { copyWithPython, findings, loaded, run } from "./pyright";
import type { Finding } from "./pyright";
import { createRandom, pick } from "./random";

const [project, folder, seed, count] = process.argv.slice(2);
if (!project || !folder || !seed || !count) {
  console.error(
    `Usage: bun tasks/moves-python.ts <project> <own folder> <seed> <count>

Moves random files and folders in Python in a copy of a Git project, and back again.
Pyright may find nothing new that the answer doesn't name, and Python has to load
every module that it could load before. Pyright comes from "uvx pyright", or from the
command in PYRIGHT. Python comes from PYTHON, and needs the packages of the project.
Exit code 1 if something is wrong.`,
  );
  process.exit(2);
}

const PROGRAM =
  process.env.CODEMAP_PROGRAM ??
  resolve(import.meta.dirname, "../target/fast/codemap");
const root = copyWithPython(project, folder);
/** What it says about types changes with the order of the files. */
const ABOUT_IMPORTS = /import|module|undefined|not defined|unbound/i;
const random = createRandom(Number(seed));

interface Answer {
  applied?: boolean;
  error?: string;
  moved: { from: string; to: string }[];
  changed: unknown[];
  left_alone: { file_path: string; line_start: number; text: string }[];
}

const git = (...args: string[]): string => run(root, "git", args);
const move = (from: string, to: string): Answer =>
  JSON.parse(
    run(root, PROGRAM, ["move", from, to, "--yes", "--json"]),
  ) as Answer;

const importFindings = (): Finding[] =>
  findings(root).filter(({ text }) => ABOUT_IMPORTS.test(text));

/** What is there more often than before. */
function newFindings(
  before: readonly Finding[],
  placeOf: (file: string) => string,
): Finding[] {
  const left = new Map<string, number>();
  for (const { file, text } of before) {
    const key = `${placeOf(file)} ${text}`;
    left.set(key, (left.get(key) ?? 0) + 1);
  }
  return importFindings().filter(({ file, text }) => {
    const key = `${file} ${text}`;
    const times = left.get(key) ?? 0;
    left.set(key, times - 1);
    return times <= 0;
  });
}

function randomMove(): [string, string] {
  const files = git("ls-files", "*.py").trim().split("\n");
  const file = pick(
    random,
    files.filter((path) => path.includes("/")),
  );
  const elsewhere = dirname(pick(random, files));
  const fresh = `moved${random(1000)}`;
  switch (random(5)) {
    case 0: {
      return [dirname(file), join(dirname(dirname(file)), fresh)];
    }
    case 1: {
      return [dirname(file), join(elsewhere, fresh)];
    }
    case 2: {
      return [file, join(dirname(file), `${fresh}.py`)];
    }
    case 3: {
      return [file, join(dirname(file), fresh, basename(file))];
    }
    default: {
      return [file, join(elsewhere, `${basename(file, ".py")}_${fresh}.py`)];
    }
  }
}

const kinds = { moved: 0, refused: 0, names: 0, left: 0, notTheSame: 0 };
let faults = 0;
const before = importFindings();
const loadedBefore = loaded(root);
const atFirst = git("status", "--porcelain");
for (let done = 0; done < Number(count); done++) {
  const [from, to] = randomMove();
  const what = `codemap move ${from} ${to}`;
  const answer = move(from, to);
  if (!answer.applied) {
    kinds.refused++;
    console.log(`refused ${what}: ${answer.error}`);
    continue;
  }
  kinds.moved++;
  kinds.names += answer.changed.length;
  kinds.left += answer.left_alone.length;
  const places = new Map(answer.moved.map((file) => [file.from, file.to]));
  const wrong = newFindings(before, (file) => places.get(file) ?? file).filter(
    ({ file, line, text }) =>
      !answer.left_alone.some(
        (left) =>
          left.file_path === file &&
          (left.line_start === line || text.includes(`"${left.text}`)),
      ),
  );
  const oldOf = new Map(answer.moved.map((file) => [file.to, file.from]));
  // Such as an entry in the `INSTALLED_APPS` of Django.
  const isNamed = (said: string): boolean => {
    const [, missing] = /No module named '([^']+)'/.exec(said) ?? [];
    return (
      missing !== undefined &&
      answer.left_alone.some(({ text }) => text.includes(missing))
    );
  };
  const broken = [...loaded(root)].filter(
    ([file, said]) =>
      said !== "ok" &&
      !isNamed(said) &&
      loadedBefore.get(oldOf.get(file) ?? file) === "ok",
  );
  if (broken.length > 0) {
    faults++;
    console.log(`WRONG ${what}`);
    for (const [file, said] of broken.slice(0, 3))
      console.log(`  ${file} can't be loaded: ${said}`);
    console.log(`  named: ${JSON.stringify(answer.left_alone).slice(0, 600)}`);
  }
  if (wrong.length > 0) {
    faults++;
    console.log(`WRONG ${what}`);
    for (const { file, line, text } of wrong.slice(0, 8)) {
      const code = readFileSync(join(root, file), "utf8").split("\n")[line - 1];
      console.log(`  ${file}:${line} ${text}\n    ${code}`);
    }
  }
  const back = move(to, from);
  if (!back.applied) console.log(`no way back: ${back.error}`);
  if (git("status", "--porcelain") !== atFirst) {
    kinds.notTheSame++;
    const changes = git("diff", "-U0").split("\n");
    console.log(`not the same after ${what} and back:`);
    console.log(
      changes
        .filter((line) => /^[-+][^-+]/.test(line))
        .slice(0, 4)
        .join("\n"),
    );
  }
  git("reset", "-q", "--hard");
  git("clean", "-fdq", "-e", ".codemap");
}
console.log(JSON.stringify({ ...kinds, faults }));
process.exit(faults > 0 ? 1 : 0);
