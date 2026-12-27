/**
 * Who calls a function of the wall, directly or through others. The page, its build and
 * `scripts/wall-data.ts` share this code, and the script compares every answer with the
 * one of `codemap impact`.
 */
export interface WallData {
  /** Commit of the project on the wall. */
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
   * The callers that `codemap impact` gives for each function, in base 36: a function by
   * its place on the wall, then the files that call it at their top level. The list ends
   * a branch at a caller with `.`, and one with `!` counts only for the function itself.
   */
  callers: string;
  /** Distances that the walk below gets wrong, as `[caller, distance]`. */
  distances: Record<number, [number, number][]>;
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

interface Edge {
  from: number;
  isEnd: boolean;
  isOnlyDirect: boolean;
}

export interface Answer {
  /** The functions that the question is about. A file can have several with one name. */
  own: number[];
  /** Caller and its distance. A number from `wall.count` on is the top level of a file. */
  callers: Map<number, number>;
}

export type Wall = ReturnType<typeof readWall>;

export function readWall(data: WallData) {
  const fileOf = data.perFile.flatMap((count, file) =>
    Array<number>(count).fill(file),
  );
  const labels = data.names.split("\n");
  const names = labels.map((label) => label.slice(label.lastIndexOf(">") + 1));
  const edges = data.callers.split(",").map((list) =>
    list === ""
      ? []
      : list.split(" ").map((item): Edge => ({
          from: Number.parseInt(item, 36),
          isEnd: item.endsWith("."),
          isOnlyDirect: item.endsWith("!"),
        })),
  );
  const ownOf = (index: number): number[] =>
    names.flatMap((name, other) =>
      name === names[index] && fileOf[other] === fileOf[index] ? [other] : [],
    );

  const ask = (index: number): Answer => {
    const own = ownOf(index);
    const callers = new Map<number, number>();
    const visited = new Set(own);
    for (let step = own, distance = 1; step.length > 0; distance++) {
      const next: number[] = [];
      for (const { from, isEnd, isOnlyDirect } of step.flatMap(
        (callee) => edges[callee] ?? [],
      )) {
        if (visited.has(from) || (isOnlyDirect && distance > 1)) continue;
        if (!isEnd || !callers.has(from)) callers.set(from, distance);
        if (isEnd) continue;
        visited.add(from);
        next.push(from);
      }
      step = next;
    }
    for (const [from, distance] of data.distances[own[0]!] ?? []) {
      callers.set(from, distance);
    }
    return { own, callers };
  };

  return {
    count: names.length,
    names,
    labels: labels.map((label) => label.replace(">", ".")),
    fileOf,
    edges,
    files: data.files,
    needsFile: (index: number) => Number(data.flags[index]) % 2 === 1,
    mayMissCallers: (index: number) => Number(data.flags[index]) >= 2,
    ask,
  };
}

const quoted = (text: string): string =>
  /^[\w./@-]+$/.test(text) ? text : `'${text}'`;

/** `codemap impact` lists 500 callers unless it gets another limit. */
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

/** What stands next to the number of callers: text, the name of the function, text. */
export function callersText(
  wall: Wall,
  index: number,
  { own, callers }: Answer,
): [string, string, string] {
  const files = [...callers.keys()].filter((from) => from >= wall.count).length;
  const dots = callers.size - files;
  const things = callers.size === 1 ? "caller of" : "callers of";
  const which = own.length > 1 ? ` the ${own.length} functions called` : "";
  const places = [
    ...(dots > 0 ? [`${number(dots)} on this wall`] : []),
    `the top level of ${number(files)} ${files === 1 ? "file" : "files"}`,
  ];
  const split = files > 0 ? `: ${places.join(", and ")}.` : ".";
  const how =
    callers.size === 0
      ? " found."
      : callers.size === 1
        ? split
        : `, directly or through others${split}`;
  const open = wall.mayMissCallers(index)
    ? ` There may be ${callers.size === 0 ? "some" : "more"}, and the answer lists where to look.`
    : "";
  return [`${things}${which} `, wall.labels[index]!, how + open];
}
