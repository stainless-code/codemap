/**
 * Who calls a function of the page, directly or through others. The page, its build and
 * `scripts/wall-data.ts` share this code, and the script compares every answer with the
 * one of `codemap impact`.
 */
export interface WallData {
  /** Commit of the code that the page shows. */
  commit: string;
  codemap: string;
  files: string[];
  /** Number of functions in each file. They come in the order of the files. */
  perFile: number[];
  /** `App>render`, or only the name when it is in no class or function. One per line. */
  names: string;
  /** One digit per function: 1 when the name needs `--in`, plus 2 when callers may be missing. */
  flags: string;
  /**
   * The callers that `codemap impact` gives for each function, then for each field of a
   * class that calls something. In base 36, a caller is its place in this list, or behind
   * the end the file that calls at its top level, and then one of the `MARKS`.
   */
  callers: string;
  /**
   * The uses without a call, such as `<Save />`: for each function the number of lines,
   * then the functions around them in base 36. Empty where there are none.
   */
  uses: string;
  /** For each function its first line in the file, and how many lines it has. */
  lines: number[];
  lengths: number[];
  /** `callee.caller.line` in base 36: the first line where one function calls another. */
  sites: string;
  /** Where the walk below differs from `impact`: `[caller, distance]`, and 0 for no caller. */
  corrections: Record<number, [number, number][]>;
  answers: {
    tests: { files: number; of: number; dots: number[] };
    changes: {
      files: number;
      changed: number;
      added: number;
      removed: number;
      changedDots: number[];
      addedDots: number[];
    };
    unused: { exports: number; dots: number[] };
    error: { name: string; line: number; dots: number[] };
  };
}

interface Kind {
  /** The walk doesn't go on from this caller. */
  isEnd?: true;
  /** It only creates the object with the function. `impact` doesn't count it as a direct caller. */
  isCreator?: true;
  /** It counts for the function itself, and not when the walk comes through it. */
  isOnlyDirect?: true;
}
export const MARKS = {
  "": {},
  ".": { isEnd: true },
  "+": { isEnd: true, isCreator: true },
  "!": { isOnlyDirect: true },
  "*": { isOnlyDirect: true, isEnd: true, isCreator: true },
} satisfies Record<string, Kind>;
export type Mark = keyof typeof MARKS;
/** For each function and field its callers. */
export type Edges = readonly ReadonlyMap<number, Mark>[];

/** All callers with their distance. */
export function walk(
  edges: Edges,
  own: readonly number[],
): Map<number, number> {
  const callers = new Map<number, number>();
  const creators = new Set<number>();
  const visited = new Set(own);
  for (let step = own, distance = 1; step.length > 0; distance++) {
    const next: number[] = [];
    for (const callee of step) {
      for (const [from, mark] of edges[callee] ?? []) {
        const { isEnd, isCreator, isOnlyDirect }: Kind = MARKS[mark];
        if (visited.has(from) || (isOnlyDirect && distance > 1)) continue;
        if (!isEnd || !callers.has(from)) callers.set(from, distance);
        if (isCreator && distance === 1) creators.add(from);
        if (isEnd) continue;
        creators.delete(from);
        visited.add(from);
        next.push(from);
      }
    }
    step = next;
  }
  for (const from of creators) callers.delete(from);
  return callers;
}

export interface Answer {
  /** The functions that the question is about. A file can have several with one name. */
  own: number[];
  /** Caller and its distance. From `wall.count` on it is a field of a class, or the top level of a file. */
  callers: Map<number, number>;
  /** Lines that use it without a call, and the functions around them. */
  uses: { lines: number; dots: number[] };
}

export type Wall = ReturnType<typeof readWall>;

export function readWall(data: WallData) {
  const fileOf = data.perFile.flatMap((count, file) =>
    Array<number>(count).fill(file),
  );
  const labels = data.names.split("\n");
  const names = labels.map((label) => label.slice(label.lastIndexOf(">") + 1));
  const edges: Edges = data.callers
    .split(",")
    .map(
      (list) =>
        new Map(
          [...list.matchAll(/([\da-z]+)([^\da-z ]?)/g)].map(
            ([, from, mark]) =>
              [Number.parseInt(from!, 36), mark as Mark] as const,
          ),
        ),
    );
  const uses = data.uses.split(",").map((list) => {
    const [lines = "0", ...dots] = list === "" ? [] : list.split(" ");
    return {
      lines: Number(lines),
      dots: dots.map((dot) => Number.parseInt(dot, 36)),
    };
  });
  const ownOf = (index: number): number[] =>
    names.flatMap((name, other) =>
      name === names[index] && fileOf[other] === fileOf[index] ? [other] : [],
    );

  const ask = (index: number): Answer => {
    const own = ownOf(index);
    const callers = walk(edges, own);
    for (const [from, distance] of data.corrections[own[0]!] ?? []) {
      if (distance === 0) callers.delete(from);
      else callers.set(from, distance);
    }
    return { own, callers, uses: uses[own[0]!] ?? { lines: 0, dots: [] } };
  };

  return {
    count: names.length,
    names,
    labels: labels.map((label) => label.replace(">", ".")),
    fileOf,
    edges,
    uses,
    files: data.files,
    needsFile: (index: number) => Number(data.flags[index]) % 2 === 1,
    mayMissCallers: (index: number) => Number(data.flags[index]) >= 2,
    ask,
  };
}

const quoted = (text: string): string =>
  /^[\w./@-]+$/.test(text) ? text : `'${text}'`;

/** `codemap impact` stops after 500 callers unless it gets a higher limit. */
export const callersCommand = (
  { names, files, fileOf, needsFile }: Wall,
  index: number,
  callers: number,
): string =>
  [
    `codemap impact ${quoted(names[index]!)}`,
    ...(needsFile(index) ? [`--in ${quoted(files[fileOf[index]!]!)}`] : []),
    "--direction up --depth 0",
    ...(callers > 500 ? ["--limit 2000"] : []),
  ].join(" ");

export const number = (value: number): string => value.toLocaleString("en");

/** The number of the answer, and the text next to it: text, name of the function, text. */
export function describeAnswer(
  wall: Wall,
  index: number,
  { own, callers, uses }: Answer,
): { number: number; text: [string, string, string] } {
  const name = wall.labels[index]!;
  const which = own.length > 1 ? `the ${own.length} functions called ` : "";
  const open = wall.mayMissCallers(index)
    ? ` There may be ${callers.size === 0 ? "some" : "more"}, and the answer lists where to look.`
    : "";
  if (callers.size === 0 && uses.lines > 0) {
    const line = uses.lines === 1 ? "line uses" : "lines use";
    return {
      number: uses.lines,
      text: [
        `${line} ${which}`,
        name,
        ` without a call, such as <X />.${open}`,
      ],
    };
  }
  const direct = [...callers.values()].filter((steps) => steps === 1).length;
  const outside = [...callers.keys()].filter((from) => from >= wall.count);
  const how =
    callers.size === 0
      ? " found."
      : callers.size === direct
        ? "."
        : `: ${number(direct)} directly and ${number(callers.size - direct)} through others.`;
  const noDot =
    outside.length > 0
      ? ` Outside of functions, so without a pin: ${number(outside.length)}.`
      : "";
  const alsoUsed =
    uses.lines > 0
      ? ` Lines that use it without a call: ${number(uses.lines)}.`
      : "";
  return {
    number: callers.size,
    text: [
      `${callers.size === 1 ? "caller of" : "callers of"} ${which}`,
      name,
      how + noDot + alsoUsed + open,
    ],
  };
}

/** The same in a few words, for the top of the page. */
export function shortAnswer({ callers, uses }: Answer): {
  number: number;
  text: string;
} {
  if (callers.size === 0 && uses.lines > 0) {
    return {
      number: uses.lines,
      text: `${uses.lines === 1 ? "line uses" : "lines use"} it without a call.`,
    };
  }
  const direct = [...callers.values()].filter((steps) => steps === 1).length;
  if (callers.size === 0) return { number: 0, text: "callers found." };
  return {
    number: callers.size,
    text: `${callers.size === 1 ? "caller" : "callers"} can break. ${number(direct)} ${direct === 1 ? "calls" : "call"} it directly.`,
  };
}

const lineCount = (lines: number): string =>
  `${number(lines)} ${lines === 1 ? "line" : "lines"}`;

export const describePlace = (
  { files, fileOf }: Wall,
  { lengths }: WallData,
  index: number,
): string =>
  [lineCount(lengths[index]!), "in", files[fileOf[index]!]!].join(" ");
