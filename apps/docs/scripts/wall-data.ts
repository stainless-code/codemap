/**
 * Writes the data of the pins on the home page, one for each function of Codemap itself:
 *
 *   bun apps/docs/scripts/wall-data.ts <clone> <codemap>
 *
 * `<clone>` is a clone of this repository at the tag of a release, with its other tags, and
 * `<codemap>` the path to the program of the same release. The ports 7971 to 7976 have to
 * be free. It asks `codemap impact` twice for every name, for the direct and for all
 * callers, so it takes 5 to 20 minutes. It writes the file only when the page gets each of
 * these answers right.
 *
 * After a new run, check what doesn't come from the file:
 *
 * - The pictures of the first answer: `public/home.png` for shared links, and those in
 *   `public/pins/`, which the page shows until the pins are there.
 * - The text for `home.png` in `pages/index.astro` describes that picture.
 * - `docs/benchmark.md`, "Numbers on the website", names the numbers of the pins.
 */
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import type { Mark, WallData } from "../pages/_home/callers";
import { callersCommand, readWall, walk } from "../pages/_home/callers";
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
  end: number;
  exported: number;
}
const symbolsWhere = (condition: string): Dot[] =>
  db
    .query<Dot, []>(
      `SELECT id, file_path AS file, name, parent_name AS parent, line_start AS line,
              line_end AS "end", is_exported AS exported
       FROM symbols s WHERE ${condition}
       ORDER BY file_path, line_start, id`,
    )
    .all();
const dots = symbolsWhere(
  "kind IN ('function', 'method', 'class', 'getter', 'setter')",
);
/** Fields of a class that call something, as in `save = debounce(() => send())`. They have no dot. */
const fields = symbolsWhere(
  `kind = 'property' AND EXISTS (
     SELECT 1 FROM calls c
     WHERE c.file_path = s.file_path AND c.line_start BETWEEN s.line_start AND s.line_end)`,
);
const nodes = [...dots, ...fields];
const files = db
  .query<{ path: string }, []>("SELECT path FROM files ORDER BY path")
  .all()
  .map(({ path }) => path);

const atPlace = new Map(
  nodes.map(({ file, name, line }, i) => [`${file}\0${name}\0${line}`, i]),
);
const dotAt = (file: string, name: string, line: number): number | undefined =>
  atPlace.get(`${file}\0${name.slice(name.lastIndexOf(".") + 1)}\0${line}`);
const topLevelOf = new Map(files.map((file, i) => [file, nodes.length + i]));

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
  warning?: string;
  note?: string;
  not_checked?: object;
}
const isUse = ({ edge }: Match): boolean => edge === "used_by";
/** The rest are uses, and what extends or implements a class. */
const isCaller = ({ edge }: Match): boolean =>
  !["used_by", "extended_by", "implemented_by"].includes(edge);
const callerOf = ({ file_path, name, line_start }: Match): number => {
  const caller =
    name === "<module>"
      ? topLevelOf.get(file_path)
      : atPlace.get(`${file_path}\0${name}\0${line_start}`);
  if (caller === undefined)
    throw new Error(`unknown caller: ${file_path} ${name}`);
  return caller;
};

/** The functions and fields of one question: those with the same name in the same file. */
const groups = [
  ...Map.groupBy(
    nodes.keys(),
    (i) => `${nodes[i]!.file}\0${nodes[i]!.name}`,
  ).values(),
];
const groupOf = new Map(
  groups.flatMap((own) => own.map((dot) => [dot, own] as const)),
);
const dotsIn = Map.groupBy(dots.keys(), (dot) => dots[dot]!.file);
const inOneFile = new Set(
  db
    .query<{ name: string }, []>(
      "SELECT name FROM symbols GROUP BY name HAVING count(DISTINCT file_path) = 1",
    )
    .all()
    .map(({ name }) => name),
);

interface Answers {
  direct: Match[];
  callers: Match[];
  uses: Match[];
  mayMiss: boolean;
}
const answers = new Map<number, Answers>();
/** The index is complete by now. Without this, the servers wait for each other to check it. */
const config = join(tmpdir(), "codemap-wall.json");
writeFileSync(config, JSON.stringify({ autoIndex: false }));
async function askAll(port: number, waiting: number[][]): Promise<void> {
  const server = Bun.spawn(
    [
      program!,
      "serve",
      "--port",
      String(port),
      "--no-watch",
      "--config",
      config,
    ],
    { cwd: clone, stdout: "ignore", stderr: "ignore" },
  );
  process.on("exit", () => server.kill());
  const post = async (body: object): Promise<Impact> => {
    const response = await fetch(`http://127.0.0.1:${port}/tool/impact`, {
      method: "POST",
      body: JSON.stringify(body),
    });
    if (response.status === 503) {
      await Bun.sleep(1000);
      return post(body);
    }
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
      const { name, file } = nodes[own[0]!]!;
      const question = {
        target: name,
        ...(inOneFile.has(name) ? {} : { in: file }),
        direction: "up",
        limit: 2000,
        format: "json",
      };
      const direct = await post({ ...question, depth: 1 });
      const all = await post({ ...question, depth: 0 });
      if (all.summary.terminated_by === "limit") {
        throw new Error(`${name} has more callers than the page asks for`);
      }
      answers.set(own[0]!, {
        direct: direct.matches.filter(isCaller),
        callers: all.matches.filter(isCaller),
        uses: all.matches.filter(isUse),
        mayMiss:
          all.summary.terminated_by === "callers_may_be_missing" ||
          Boolean(all.warning ?? all.note ?? all.not_checked),
      });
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
const byId = new Map(nodes.map(({ id }, i) => [id, i]));
const callersInIndex = new Map<number, Map<number, boolean>>();
for (const { file, from, to, creates } of calls) {
  const callee = byId.get(to);
  const caller = from === null ? topLevelOf.get(file) : byId.get(from);
  if (callee === undefined || caller === undefined) continue;
  const known = callersInIndex.get(callee) ?? new Map<number, boolean>();
  known.set(caller, creates === 1 && known.get(caller) !== false);
  callersInIndex.set(callee, known);
}

/** For each function and field its callers, first as `impact` gives them for itself. */
const edges: Map<number, Mark>[] = nodes.map(() => new Map());
for (const own of groups) {
  const answer = answers.get(own[0]!)!;
  const notFollowed = new Set(
    answer.callers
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
      const mark =
        match.edge === "created_by" ? "+" : notFollowed.has(caller) ? "." : "";
      edges[callee]!.set(caller, mark);
    }
    for (const other of own) {
      const creates = known?.get(other);
      if (other !== callee && creates !== undefined) {
        edges[callee]!.set(other, creates ? "+" : "");
      }
    }
  }
}

/** The answers that go through a node, with the distances in them. */
const goesThrough = nodes.map((): Map<number, number>[] => []);
for (const own of groups) {
  const { callers } = answers.get(own[0]!)!;
  const distances = new Map([
    ...own.map((node) => [node, 0] as const),
    ...callers.map((match) => [callerOf(match), match.depth] as const),
  ]);
  for (const match of callers) {
    if (match.edge === "created_by" || match.not_followed) continue;
    goesThrough[callerOf(match)]?.push(distances);
  }
}
// `impact` finds more callers for the function itself than on a way through it. A caller
// that most ways don't have right behind the function counts only for the function itself.
for (const [callee, callers] of edges.entries()) {
  const ways = goesThrough[callee]!;
  for (const [caller, mark] of callers) {
    const without = ways.filter(
      (distances) =>
        (distances.get(caller) ?? Infinity) > distances.get(callee)! + 1,
    );
    if (without.length <= ways.length / 2) continue;
    if (mark === "") callers.set(caller, "!");
    if (mark === "+") callers.set(caller, "*");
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
}>(`${questions.changes.command} --limit 5000`);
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
    const { mayMiss } = answers.get(own[0]!)!;
    return own.map((dot) => [dot, mayMiss] as const);
  }),
);
/** The innermost function of the wall around a line. */
const around = (file: string, line: number): number | undefined =>
  dotsIn
    .get(file)
    ?.filter((dot) => dots[dot]!.line <= line && line <= dots[dot]!.end)
    .toSorted((a, b) => dots[b]!.line - dots[a]!.line)[0];
const usesOf = (dot: number): string => {
  const own = groupOf.get(dot)!;
  const { uses } = answers.get(own[0]!)!;
  const users = uses
    .map((use) => around(use.file_path, use.line_start!))
    .filter(isDot)
    .filter((user) => !own.includes(user));
  return uses.length === 0
    ? ""
    : [
        uses.length,
        ...[...new Set(users)].map((user) => user.toString(36)),
      ].join(" ");
};
/** The first line where one function calls another. */
const sites = db
  .query<{ from: number; to: number; line: number }, []>(
    `SELECT caller_symbol_id AS "from", callee_symbol_id AS "to", min(line_start) AS line
     FROM calls WHERE caller_symbol_id IS NOT NULL AND callee_symbol_id IS NOT NULL
     GROUP BY 1, 2`,
  )
  .all()
  .flatMap(({ from, to, line }) => {
    const caller = byId.get(from);
    const callee = byId.get(to);
    const isOnPage = [caller, callee].every(
      (node) => node !== undefined && node < dots.length,
    );
    return isOnPage ? [[callee!, caller!, line]] : [];
  });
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
  callers: edges
    .map((callers) =>
      [...callers]
        .toSorted(([a], [b]) => a - b)
        .map(([caller, mark]) => caller.toString(36) + mark)
        .join(" "),
    )
    .join(","),
  uses: dots.map((_, dot) => usesOf(dot)).join(","),
  lines: dots.map(({ line }) => line),
  lengths: dots.map(({ line, end }) => end - line + 1),
  sites: sites
    .map((site) => site.map((part) => part.toString(36)).join("."))
    .join(" "),
  corrections: {},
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

const asked = groups.filter(([first]) => first! < dots.length);
const rightCallers = (own: number[]): Map<number, number> =>
  new Map(
    answers
      .get(own[0]!)!
      .callers.filter(({ edge, depth }) => edge !== "created_by" || depth > 1)
      .map((match) => [callerOf(match), match.depth]),
  );
for (const own of asked) {
  const right = rightCallers(own);
  const walked = walk(edges, own);
  const corrections = [
    ...[...right].filter(([caller, steps]) => walked.get(caller) !== steps),
    ...[...walked.keys()]
      .filter((caller) => !right.has(caller))
      .map((caller): [number, number] => [caller, 0]),
  ];
  if (corrections.length > 0) data.corrections[own[0]!] = corrections;
}

const wall = readWall(data);
const wrong = asked.filter((own) => {
  const right = rightCallers(own);
  const { callers } = wall.ask(own[0]!);
  return (
    callers.size !== right.size ||
    [...right].some(([caller, steps]) => callers.get(caller) !== steps)
  );
});
console.log(
  `${asked.length} names of ${dots.length} functions: ${wrong.length} differ from impact, ${Object.keys(data.corrections).length} need corrections`,
);
if (wrong.length > 0) {
  throw new Error(
    wrong.map((own) => callersCommand(wall, own[0]!, 0)).join("\n"),
  );
}
writeFileSync(
  join(import.meta.dirname, "../pages/_home/wall-data.json"),
  `${JSON.stringify(data)}\n`,
);
