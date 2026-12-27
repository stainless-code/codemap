/**
 * Writes the data of the wall on the home page:
 *
 *   bun apps/docs/scripts/wall-data.ts <clone> <codemap>
 *
 * `<clone>` is a clone of excalidraw at the commit that the page shows, and `<codemap>`
 * the path to the program of the release that answers. The ports 7971 to 7976 have to be
 * free. It asks `codemap impact` twice for every name
 * on the wall, for the direct and for all callers, so it takes 10 to 20 minutes. It writes
 * the file only when the page gets each of these answers right.
 *
 * After a new run, check what doesn't come from the file:
 *
 * - `public/home.png` (shared links) and `public/wall.png` (without JavaScript) are pictures
 *   of the first answer.
 * - The text for `home.png` in `pages/index.astro` describes that picture.
 * - `docs/benchmark.md`, "Numbers on the website", names the numbers of the wall.
 */
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import type { WallData } from "../pages/_home/callers";
import { callersCommand, readWall } from "../pages/_home/callers";
import { questions } from "../pages/_home/questions";

const SERVERS = 6;
const FIRST_PORT = 7971;

const [clone, program] = process.argv.slice(2).map((path) => resolve(path));
if (!clone || !program)
  throw new Error("usage: wall-data.ts <clone> <codemap>");

const run = (command: string, args: string[]): string => {
  const { status, stdout, stderr } = spawnSync(command, args, {
    cwd: clone,
    encoding: "utf8",
    env: { ...process.env, NO_COLOR: "1" },
    maxBuffer: 1 << 28,
  });
  if (status !== 0) throw new Error(`${command} ${args.join(" ")}: ${stderr}`);
  return stdout;
};
/** Runs a command of the page, with `--json` in place of `--summary`. */
const answerTo = <T>(command: string): T => {
  const args = [...command.matchAll(/'([^']*)'|(\S+)/g)]
    .map((part) => part[1] ?? part[2]!)
    .slice(1)
    .filter((arg) => arg !== "--summary");
  return JSON.parse(run(program, [...args, "--json"]));
};

run(program, ["--full"]);
const db = new Database(join(clone, ".codemap/index.db"));

interface Dot {
  id: number;
  file: string;
  name: string;
  parent: string | null;
  line: number;
  exported: number;
}
const dots = db
  .query<Dot, []>(
    `SELECT id, file_path AS file, name, parent_name AS parent, line_start AS line,
            is_exported AS exported
     FROM symbols WHERE kind IN ('function', 'method', 'class', 'getter', 'setter')
     ORDER BY file_path, line_start, id`,
  )
  .all();
const files = db
  .query<{ path: string }, []>("SELECT path FROM files ORDER BY path")
  .all()
  .map(({ path }) => path);

const atPlace = new Map(
  dots.map(({ file, name, line }, i) => [`${file}\0${name}\0${line}`, i]),
);
const dotAt = (file: string, name: string, line: number): number | undefined =>
  atPlace.get(`${file}\0${name.slice(name.lastIndexOf(".") + 1)}\0${line}`);
const topLevelOf = new Map(files.map((file, i) => [file, dots.length + i]));

// ---------------------------------------------------------------- the callers --

interface Match {
  file_path: string;
  name: string;
  line_start?: number;
  depth: number;
  edge: string;
  not_followed?: true;
}
interface Impact {
  matches: Match[];
  summary: { nodes: number; terminated_by: string };
}
const callerOf = ({ file_path, name, line_start }: Match): number => {
  const caller =
    name === "<module>"
      ? topLevelOf.get(file_path)
      : atPlace.get(`${file_path}\0${name}\0${line_start}`);
  if (caller === undefined) throw new Error(`no dot: ${file_path} ${name}`);
  return caller;
};

/** The dots of one question: those with the same name in the same file. */
const groups = [
  ...Map.groupBy(
    dots.keys(),
    (i) => `${dots[i]!.file}\0${dots[i]!.name}`,
  ).values(),
];
const inOneFile = new Set(
  db
    .query<{ name: string }, []>(
      "SELECT name FROM symbols GROUP BY name HAVING count(DISTINCT file_path) = 1",
    )
    .all()
    .map(({ name }) => name),
);

const answers = new Map<number, { direct: Match[]; all: Impact }>();
async function askAll(port: number, waiting: number[][]): Promise<void> {
  const server = Bun.spawn(
    [program!, "serve", "--port", String(port), "--no-watch"],
    { cwd: clone, stdout: "ignore", stderr: "ignore" },
  );
  const post = async (body: object): Promise<Impact> => {
    const response = await fetch(`http://127.0.0.1:${port}/tool/impact`, {
      method: "POST",
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(await response.text());
    return (await response.json()) as Impact;
  };
  try {
    while (
      !(await fetch(`http://127.0.0.1:${port}/health`).catch(() => null))
    ) {
      if (server.exitCode !== null) throw new Error(`port ${port} is in use`);
      await Bun.sleep(100);
    }
    for (let own = waiting.pop(); own; own = waiting.pop()) {
      const { name, file } = dots[own[0]!]!;
      const question = {
        target: name,
        ...(inOneFile.has(name) ? {} : { in: file }),
        direction: "up",
        limit: 2000,
      };
      const direct = await post({ ...question, depth: 1 });
      const all = await post({ ...question, depth: 0 });
      if (all.summary.terminated_by === "limit") {
        throw new Error(`${name} has more callers than the page asks for`);
      }
      answers.set(own[0]!, { direct: direct.matches, all });
      if (answers.size % 500 === 0) {
        console.log(`${answers.size} of ${groups.length} names`);
      }
    }
  } finally {
    server.kill();
  }
}
const waiting = [...groups];
await Promise.all(
  Array.from({ length: SERVERS }, (_, i) => askAll(FIRST_PORT + i, waiting)),
);

/** Where a file has several functions with one name, the index knows which one is meant. */
const calls = db
  .query<
    { file: string; from: number | null; to: number; creates: number },
    []
  >(
    `SELECT DISTINCT file_path AS file, caller_symbol_id AS "from",
            callee_symbol_id AS "to", provenance = 'creates' AS creates
     FROM calls WHERE callee_symbol_id IS NOT NULL`,
  )
  .all();
const byId = new Map(dots.map(({ id }, i) => [id, i]));
const callersInIndex = new Map<number, Map<number, boolean>>();
for (const { file, from, to, creates } of calls) {
  const callee = byId.get(to);
  const caller = from === null ? topLevelOf.get(file) : byId.get(from);
  if (callee === undefined || caller === undefined) continue;
  const known = callersInIndex.get(callee) ?? new Map<number, boolean>();
  known.set(caller, creates === 1 && known.get(caller) !== false);
  callersInIndex.set(callee, known);
}

/** For each dot its direct callers, and whether the list of callers ends there. */
const direct: Map<number, boolean>[] = dots.map(() => new Map());
for (const own of groups) {
  const answer = answers.get(own[0]!)!;
  const notFollowed = new Set(
    answer.all.matches
      .filter((match) => match.depth === 1 && match.not_followed)
      .map(callerOf),
  );
  for (const callee of own) {
    const known = callersInIndex.get(callee);
    for (const match of answer.direct) {
      const caller = callerOf(match);
      const isOfAnother =
        !known?.has(caller) &&
        own.some((other) => callersInIndex.get(other)?.has(caller));
      if (isOfAnother) continue;
      const isEnd = match.edge === "created_by" || notFollowed.has(caller);
      direct[callee]!.set(caller, isEnd);
    }
    for (const other of own) {
      const creates = known?.get(other);
      if (other !== callee && creates !== undefined) {
        direct[callee]!.set(other, creates);
      }
    }
  }
}

/** Callers that are in the answer for the function itself and in no answer that goes through it. */
const onlyDirect = dots.map(() => new Set<number>());
for (const own of groups) {
  const { matches } = answers.get(own[0]!)!.all;
  const listed = new Set([...own, ...matches.map(callerOf)]);
  for (const match of matches) {
    if (match.edge === "created_by" || match.not_followed) continue;
    const callee = callerOf(match);
    for (const caller of direct[callee]?.keys() ?? []) {
      if (!listed.has(caller)) onlyDirect[callee]!.add(caller);
    }
  }
}

// --------------------------------------------------------- the other questions --

interface Place {
  name: string;
  file_path: string;
  line_start: number;
  change: string;
  methods?: Place[];
}
const isDot = (dot: number | undefined): dot is number => dot !== undefined;
const tests = answerTo<{ test_path: string }[]>(questions.tests.command);
const testFiles = new Set(tests.map((test) => test.test_path));
const changes = answerTo<{
  files: { changed: number };
  declarations: { changed: number; added: number; removed: number };
  list: Place[];
}>(questions.changes.command);
const changedPlaces = changes.list.flatMap((place) => [
  place,
  ...(place.methods ?? []),
]);
const dotsWith = (change: string): number[] =>
  changedPlaces
    .filter((place) => place.change === change)
    .map((place) => dotAt(place.file_path, place.name, place.line_start))
    .filter(isDot);
const unused = answerTo<{ name: string; kind: string; file_path: string }[]>(
  questions.unused.command,
);
const exportedDot = new Map(
  dots.flatMap(({ file, name, parent, exported }, i) =>
    exported && parent === null ? [[`${file}\0${name}`, i] as const] : [],
  ),
);
const { hits } = answerTo<{
  hits: {
    file_path: string;
    line_start: number;
    symbol: { name: string; line_start: number };
  }[];
}>(questions.error.command);
if (hits.length !== 1)
  throw new Error("the page expects one line with the error");
const [{ file_path, line_start, symbol }] = hits as [(typeof hits)[0]];

const mayMissCallers = new Map(
  groups.flatMap((own) => {
    const { terminated_by } = answers.get(own[0]!)!.all.summary;
    return own.map((dot) => [dot, terminated_by !== "exhausted"] as const);
  }),
);
const data: WallData = {
  commit: run("git", ["rev-parse", "--short=7", "HEAD"]).trim(),
  codemap: run(program, ["--version"]).trim(),
  files,
  perFile: files.map((file) => dots.filter((dot) => dot.file === file).length),
  names: dots
    .map(({ parent, name }) =>
      parent && parent !== name ? `${parent}>${name}` : name,
    )
    .join("\n"),
  flags: dots
    .map(
      ({ name }, i) =>
        (inOneFile.has(name) ? 0 : 1) + (mayMissCallers.get(i) ? 2 : 0),
    )
    .join(""),
  callers: direct
    .map((callers, callee) =>
      [...callers]
        .sort(([a], [b]) => a - b)
        .map(([caller, isEnd]) => {
          const mark = isEnd ? "." : onlyDirect[callee]!.has(caller) ? "!" : "";
          return caller.toString(36) + mark;
        })
        .join(" "),
    )
    .join(","),
  distances: {},
  answers: {
    tests: {
      files: tests.length,
      of: files.filter((file) => /\.test\.\w+$/.test(file)).length,
      dots: [...dots.keys()].filter((i) => testFiles.has(dots[i]!.file)),
    },
    changes: {
      files: changes.files.changed,
      changed: changes.declarations.changed,
      added: changes.declarations.added,
      removed: changes.declarations.removed,
      changedDots: dotsWith("changed"),
      addedDots: dotsWith("added"),
    },
    unused: {
      exports: unused.length,
      dots: unused
        .filter(({ kind }) => kind === "value")
        .map((row) => exportedDot.get(`${row.file_path}\0${row.name}`))
        .filter(isDot),
    },
    error: {
      name: symbol.name,
      line: line_start,
      dots: [dotAt(file_path, symbol.name, symbol.line_start)].filter(isDot),
    },
  },
};

// ------------------------------------------------------------------ the check --

const wall = readWall(data);
const wrong: string[] = [];
let corrected = 0;
for (const own of groups) {
  const { matches, summary } = answers.get(own[0]!)!.all;
  const right = new Map(matches.map((match) => [callerOf(match), match.depth]));
  const { callers } = wall.ask(own[0]!);
  const isSame =
    callers.size === summary.nodes &&
    [...right.keys()].every((caller) => callers.has(caller));
  if (!isSame) wrong.push(callersCommand(wall, own[0]!, summary.nodes));
  const distances = [...right].filter(
    ([caller, distance]) => callers.get(caller) !== distance,
  );
  if (distances.length > 0) {
    data.distances[own[0]!] = distances;
    corrected++;
  }
}
console.log(
  `${groups.length} names of ${dots.length} functions: ${wrong.length} with other callers, ${corrected} with corrected distances`,
);
if (wrong.length > 0) throw new Error(wrong.slice(0, 20).join("\n"));
writeFileSync(
  join(import.meta.dirname, "../pages/_home/wall-data.json"),
  `${JSON.stringify(data)}\n`,
);
