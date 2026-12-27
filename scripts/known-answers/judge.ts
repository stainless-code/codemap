export type Unit = "functions" | "files" | "lines" | "names";

export interface KnownCase {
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
  warned: string[];
  unplaced: number;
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
  /(\.|-)(test|spec|bench|e2e|stories|integration-test)\.|(^|\/)(tests?|__tests__|__mocks__|__checks__|test-utils?|integration|integration-tests|samples?|examples?|example-apps|fixtures|benchmarks?|playwright|e2e|stories|vitest-mocks)\//;
const PLACE = /^([^\s:]+\.\w+)(?::[\d,]+)?$/;

const pathOf = (item: string) => item.replace(/(#|:\d+$).*/, "");

function itemOf(row: Row, unit: Unit): string {
  const path = String(row.file_path ?? row.descendant_file_path);
  const name = String(row.name ?? row.descendant_name);
  if (unit === "files") return path;
  if (unit === "names") return name;
  if (unit === "lines") return `${path}:${row.line_start}`;
  return `${path}#${name === "<module>" ? "(top)" : name}`;
}

function placesIn(value: unknown): string[] {
  if (typeof value === "string") {
    const path = PLACE.exec(value)?.[1];
    return path === undefined ? [] : [path];
  }
  if (typeof value !== "object" || value === null) return [];
  return Object.values(value).flatMap(placesIn);
}

export function readCodemap(stdout: string, unit: Unit): Reply {
  const reply = JSON.parse(stdout);
  const rows: Row[] | undefined = Array.isArray(reply)
    ? reply
    : (reply.matches ?? reply.hits ?? reply.lost_last_use);
  if (rows === undefined) throw new Error(`no list in ${stdout.slice(0, 200)}`);
  const { passed_on = [], in_components = [] } = reply.not_checked ?? {};
  const counts: number[] = [
    ...passed_on.map(({ uses }: { uses: number }) => uses),
    ...in_components.map(({ files }: { files: number }) => files),
  ];
  return {
    given: rows.map((row) => itemOf(row, unit)),
    warned: [reply.possible_calls, reply.not_checked].flatMap(placesIn),
    unplaced: counts.reduce((sum, count) => sum + count - 1, 0),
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

export function judge(known: KnownCase, reply: Reply): Score {
  const only = new RegExp(known.only ?? "");
  const isJudged = (item: string) =>
    (known.among?.includes(item) ?? true) &&
    only.test(item) &&
    (known.with_tests === true || !TEST_FILE.test(pathOf(item)));
  const given = [...new Set(reply.given)].filter(isJudged);
  const answer = known.answer.map((item) => [item].flat());
  const isGiven = (names: string[]) =>
    names.some((name) => given.some((item) => fits(item, name)));

  const missing = answer.filter((names) => !isGiven(names));
  const places = new Set(reply.warned);
  const isWarned = ([name]: string[]) => places.has(pathOf(name!));
  const unnamed = missing.filter((names) => !isWarned(names));
  const counted = unnamed.slice(0, reply.unplaced);
  const first = (names: string[]) => names[0]!;
  return {
    right: answer.length - missing.length,
    warned: [...missing.filter(isWarned), ...counted].map(first),
    silent: unnamed.slice(reply.unplaced).map(first),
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
