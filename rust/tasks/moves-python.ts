import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";

import { createRandom, pick } from "./random";

const [project, folder, seed, count] = process.argv.slice(2);
if (!project || !folder || !seed || !count) {
  console.error(
    `Usage: bun tasks/moves-python.ts <project> <own folder> <seed> <count>

Moves random files and folders in Python in a copy of a Git project, and back again.
Pyright may find nothing new that the answer doesn't name. It comes from
"uvx pyright", or from the command in PYRIGHT. Exit code 1 if something is wrong.`,
  );
  process.exit(2);
}

const PROGRAM =
  process.env.CODEMAP_PROGRAM ??
  resolve(import.meta.dirname, "../target/fast/codemap");
const PYRIGHT = (process.env.PYRIGHT ?? "uvx pyright").split(" ");
mkdirSync(folder, { recursive: true });
const root = join(realpathSync(folder), basename(project));
if (!existsSync(root)) cpSync(project, root, { recursive: true });
mkdirSync(join(root, ".codemap"), { recursive: true });
writeFileSync(join(root, ".codemap/config.json"), `{ "python": true }\n`);
const sources = [
  ...new Set(
    readdirSync(root, { recursive: true, encoding: "utf8" })
      .filter((path) => /(?:^|\/)(?:src\/.*\.py|pyproject\.toml)$/.test(path))
      .map((path) => path.replace(/(^|\/)src\/.*/, "$1src"))
      .map((path) => (path.endsWith(".toml") ? dirname(path) : path))
      .map((path) => `../${path}`),
  ),
];
const settings = join(root, ".codemap/pyrightconfig.json");
writeFileSync(
  settings,
  JSON.stringify({
    include: [".."],
    exclude: ["**/node_modules", "**/.venv"],
    executionEnvironments: [{ root: "..", extraPaths: sources }],
    typeCheckingMode: "basic",
  }),
);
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

function run(command: string, args: readonly string[]): string {
  const { stdout, stderr } = spawnSync(command, args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 2 ** 28,
  });
  return stdout || stderr;
}
const git = (...args: string[]): string => run("git", args);
const move = (from: string, to: string): Answer =>
  JSON.parse(run(PROGRAM, ["move", from, to, "--yes", "--json"])) as Answer;

interface Finding {
  file: string;
  line: number;
  text: string;
}
function findings(): Finding[] {
  const [command, ...args] = PYRIGHT;
  const out = run(command!, [...args, "-p", settings, "--outputjson"]);
  const { generalDiagnostics } = JSON.parse(out) as {
    generalDiagnostics: {
      file: string;
      rule?: string;
      message: string;
      range: { start: { line: number } };
    }[];
  };
  return generalDiagnostics
    .map(({ file, rule, message, range }) => ({
      file: relative(root, file),
      line: range.start.line + 1,
      text: `${rule} ${message}`,
    }))
    .filter(({ text }) => ABOUT_IMPORTS.test(text));
}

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
  return findings().filter(({ file, text }) => {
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
const before = findings();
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
