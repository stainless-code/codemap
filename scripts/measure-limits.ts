import { lowest, median } from "./measure-process";
import type { Cost } from "./measure-process";

export const LIMITS_FILE = "fixtures/benchmark/speed-limits.json";

interface Accepted {
  job: string;
  cpu_percent?: number;
  memory_percent?: number;
  reason: string;
}

export interface Limits {
  cpu_percent: number;
  memory_percent: number;
  accepted: Accepted[];
}

export interface Compared {
  job: string;
  what: "CPU time" | "peak memory";
  before: number;
  after: number;
  percent: number;
  limit: number;
  phase?: string;
}

type Jobs = Record<string, Cost>;

const MEASURES = [
  {
    what: "CPU time",
    cost: "cpu_ms",
    phase: "ms",
    limit: "cpu_percent",
    summarize: lowest,
  },
  {
    what: "peak memory",
    cost: "peak_memory_bytes",
    phase: "peak_memory_bytes",
    limit: "memory_percent",
    summarize: middle,
  },
] as const;

function middle(values: (number | undefined)[]): number | undefined {
  const known = values.filter((value) => value !== undefined);
  return known.length === 0 ? undefined : median(known);
}

export function acceptedSince(base: Limits | undefined, now: Limits): Limits {
  const known = new Set(base?.accepted.map((entry) => JSON.stringify(entry)));
  return {
    ...now,
    accepted: now.accepted.filter((entry) => !known.has(JSON.stringify(entry))),
  };
}

function worstPhase(
  before: Cost[],
  after: Cost[],
  measure: "ms" | "peak_memory_bytes",
): string | undefined {
  const best = (costs: Cost[], phase: string) =>
    lowest(costs.map((cost) => cost.phases?.[phase]?.[measure])) ?? 0;
  const growth = (phase: string) => best(after, phase) - best(before, phase);
  return Object.keys(after[0]?.phases ?? {}).sort(
    (a, b) => growth(b) - growth(a),
  )[0];
}

export function compareJobs(
  before: Jobs[],
  after: Jobs[],
  limits: Limits,
): Compared[] {
  return Object.keys(after[0] ?? {}).flatMap((job) =>
    MEASURES.flatMap(({ what, cost, phase, limit, summarize }) => {
      const sides = [before, after].map((runs) =>
        runs.map((jobs) => jobs[job]).filter((found) => found !== undefined),
      );
      const [old, now] = sides.map((costs) =>
        summarize(costs.map((found) => found[cost])),
      );
      if (old === undefined || now === undefined) return [];
      const accepted = limits.accepted
        .filter((entry) => entry.job === job)
        .reduce((sum, entry) => sum + (entry[limit] ?? 0), 0);
      return {
        job,
        what,
        before: old,
        after: now,
        percent: (now / old - 1) * 100,
        limit: limits[limit] + accepted,
        phase: worstPhase(sides[0]!, sides[1]!, phase),
      };
    }),
  );
}

export const isWorse = (compared: Compared): boolean =>
  compared.percent > compared.limit;

export function describeWorse(
  repository: string,
  base: string,
  { job, what, percent, limit, phase }: Compared,
): string {
  const where = phase === undefined ? "" : `, most in the phase ${phase}`;
  return `${repository}, ${job}: ${percent.toFixed(1)} % more ${what} than ${base} (limit ${limit} %)${where}. If this is wanted, add it to "accepted" in ${LIMITS_FILE}.`;
}
