export type Unit = "functions" | "files" | "lines" | "names";

export const KINDS = [
  "callers",
  "dependents",
  "components",
  "uses",
  "implementers",
  "unused exports",
  "unused imports",
  "left behind",
  "text",
  "structure",
  "copied code",
  "imports",
  "tests",
] as const;

export interface KnownCase {
  kind: (typeof KINDS)[number];
  question: string;
  project: string;
  ask: Record<string, string[]>;
  unit: Unit;
  only?: string;
  among?: string[];
  with_tests?: boolean;
  answer: (string | string[])[];
  found: string;
}

export interface Reply {
  given: string[];
  places: string[][];
}

export interface Score {
  right: number;
  warned: string[];
  silent: string[];
  wrong: string[];
}

export type Numbers = Record<"right" | "warned" | "silent" | "wrong", number>;

type Row = Record<string, unknown>;

const TEST_FILE =
  /(\.|-)(test|spec|bench|e2e|stories|integration-test)\.|(^|\/)test-?[Uu]tils?(\/|\.\w+$)|(^|\/)(tests?|__tests__|__mocks__|__checks__|cypress|integration|integration-tests|samples?|examples?|example-apps|fixtures|benchmarks?|playwright|e2e|stories|vitest-mocks|testdata)\/|_test\.go$/;
const PLACE = /^(.+\.\w+):([\d,]+)$/;

const pathOf = (item: string) => item.replace(/(#|:\d+$).*/, "");

function itemOf(row: Row, unit: Unit): string {
  const path = String(
    row.file_path ?? row.test_path ?? row.descendant_file_path,
  );
  const name = String(row.caller_name ?? row.name ?? row.descendant_name);
  if (unit === "files") return path;
  if (unit === "names") return name;
  if (unit === "lines") return `${path}:${row.line_start}`;
  return `${path}#${name === "<module>" ? "(top)" : name}`;
}

const isUse = ({ edge }: Row): boolean =>
  edge !== "created_by" && edge !== "creates";

function placesIn(value: unknown, unit: Unit): string[][] {
  if (typeof value === "string") {
    const [, path, lines] = PLACE.exec(value) ?? [];
    if (path === undefined || lines === undefined) return [];
    if (unit === "files") return [[path]];
    return lines.split(",").map((line) => [`${path}:${line}`]);
  }
  if (typeof value !== "object" || value === null) return [];
  if ("file_path" in value) {
    return [[itemOf(value, unit), itemOf(value, "lines")]];
  }
  return Object.values(value).flatMap((inner) => placesIn(inner, unit));
}

export function readCodemap(stdout: string, unit: Unit): Reply {
  const reply = JSON.parse(stdout);
  const rows: Row[] | undefined = Array.isArray(reply)
    ? reply
    : (reply.matches ?? reply.hits ?? reply.lost_last_use);
  if (rows === undefined) throw new Error(`no list in ${stdout.slice(0, 200)}`);
  const { without_call = [], listed = [] } = Object.groupBy(
    rows.filter(isUse),
    ({ edge }) =>
      unit === "functions" && edge === "used_by" ? "without_call" : "listed",
  );
  const givenOnce = new Map(
    listed.map((row) => {
      const item = itemOf(row, unit);
      const line = unit === "functions" ? row.line_start : "";
      return [`${item} ${line}`, item];
    }),
  );
  const places = placesIn(
    [reply.possible_calls, reply.not_checked, without_call],
    unit,
  );
  return {
    given: [...givenOnce.values()],
    places: [...new Map(places.map((place) => [place.join(), place])).values()],
  };
}

function fits(given: string, known: string): boolean {
  if (given === known) return true;
  const [path, name] = given.split("#");
  return (
    name !== undefined &&
    known.startsWith(`${path}#`) &&
    known.endsWith(`.${name}`)
  );
}

export const isJudged = (known: KnownCase, item: string): boolean =>
  (known.among?.includes(item) ?? true) &&
  new RegExp(known.only ?? "").test(item) &&
  (known.with_tests === true || !TEST_FILE.test(pathOf(item)));

function takeOneEach(
  offers: readonly string[][],
  wanted: readonly string[][],
): Set<string[]> {
  const taken = new Set<string[]>();
  for (const offer of offers) {
    const found = wanted.find(
      (names) =>
        !taken.has(names) &&
        names.some((name) => offer.some((item) => fits(item, name))),
    );
    if (found) taken.add(found);
  }
  return taken;
}

export function judge(known: KnownCase, reply: Reply): Score {
  const fullNamesFirst = (a: string, b: string) => b.length - a.length;
  const given = reply.given
    .filter((item) => isJudged(known, item))
    .toSorted(fullNamesFirst);
  const answer = known.answer.map((item) => [item].flat());

  const right = takeOneEach(
    given.map((item) => [item]),
    answer,
  );
  const missing = answer.filter((names) => !right.has(names));
  const warned = takeOneEach(reply.places, missing);
  const first = (names: string[]) => names[0]!;
  return {
    right: right.size,
    warned: [...warned].map(first),
    silent: missing.filter((names) => !warned.has(names)).map(first),
    wrong: given.filter(
      (item) => !answer.flat().some((name) => fits(item, name)),
    ),
  };
}

export const numbersOf = (score: Score): Numbers => ({
  right: score.right,
  warned: score.warned.length,
  silent: score.silent.length,
  wrong: score.wrong.length,
});

export function whyWorse(
  before: Numbers | null,
  now: Numbers | null,
): string | undefined {
  if (before === null) return undefined;
  if (now === null) return "no answer";
  const worse = (["right", "silent", "wrong"] as const).filter((key) =>
    key === "right" ? now[key] < before[key] : now[key] > before[key],
  );
  if (worse.length === 0) return undefined;
  return worse.map((key) => `${key} ${before[key]} → ${now[key]}`).join(", ");
}
