import { isDeepStrictEqual } from "node:util";

import { z } from "zod";

import { median, middle } from "./measure-process";
import type { Cost } from "./measure-process";

export const LIMITS_FILE = "fixtures/benchmark/speed-limits.json";

export const LIMITED_JOBS = [
  "Full index",
  "CLI: symbol lookup",
  "CLI: impact",
  "CLI: recipe over all files",
  "Update after 1 edited file",
  "Update after many edited files",
  "First `gate --base`",
  "Second `gate --base`",
] as const;

export type LimitedJob = (typeof LIMITED_JOBS)[number];

const percent = z.number().positive();

const limitsSchema = z.strictObject({
  how_to_change: z.string(),
  cpu_percent: percent,
  memory_percent: percent,
  index_size_percent: percent,
  accepted: z.array(
    z
      .strictObject({
        job: z.enum(LIMITED_JOBS),
        cpu_percent: percent.optional(),
        memory_percent: percent.optional(),
        index_size_percent: percent.optional(),
        reason: z.string().trim().min(1),
      })
      .refine(
        (entry) =>
          (entry.cpu_percent ??
            entry.memory_percent ??
            entry.index_size_percent) !== undefined,
        "needs cpu_percent, memory_percent or index_size_percent",
      )
      .refine(
        (entry) =>
          entry.index_size_percent === undefined || entry.job === "Full index",
        'index_size_percent belongs to the job "Full index"',
      ),
  ),
});

type LimitsFile = z.infer<typeof limitsSchema>;
export type Limits = Omit<LimitsFile, "how_to_change">;

export function parseLimits(text: string): Limits {
  const parsed = limitsSchema.safeParse(JSON.parse(text));
  if (!parsed.success) throw new Error(z.prettifyError(parsed.error));
  return parsed.data;
}

export interface Compared {
  job: LimitedJob;
  what: (typeof MEASURES)[number]["what"];
  runs: number;
  before: number;
  after: number;
  percent: number;
  limit: number;
  phase?: string;
}

type Jobs = Partial<Record<string, Cost>>;

const MEASURES = [
  {
    what: "CPU time",
    jobs: LIMITED_JOBS,
    cost: "cpu_ms",
    phase: "ms",
    limit: "cpu_percent",
  },
  {
    what: "peak memory",
    jobs: LIMITED_JOBS,
    cost: "peak_memory_bytes",
    phase: "peak_memory_bytes",
    limit: "memory_percent",
  },
  {
    what: "index size",
    jobs: ["Full index"],
    cost: "index_bytes",
    phase: undefined,
    limit: "index_size_percent",
  },
] as const;

export function acceptedSince(
  base: { accepted: unknown[] } | undefined,
  now: Limits,
): Limits {
  return {
    ...now,
    accepted: now.accepted.filter(
      (entry) => !base?.accepted.some((old) => isDeepStrictEqual(old, entry)),
    ),
  };
}

function worstPhase(
  before: Cost[],
  after: Cost[],
  measure: "ms" | "peak_memory_bytes",
): string | undefined {
  const costOf = (costs: Cost[], phase: string) =>
    middle(costs.map((cost) => cost.phases?.[phase]?.[measure])) ?? 0;
  const growth = (phase: string) =>
    costOf(after, phase) - costOf(before, phase);
  return Object.keys(after[0]?.phases ?? {}).sort(
    (a, b) => growth(b) - growth(a),
  )[0];
}

function medianChange(
  before: (number | undefined)[],
  after: (number | undefined)[],
): number {
  const changes = after.map((value, i) => {
    const base = before[i];
    return base && value ? (value / base - 1) * 100 : NaN;
  });
  return changes.length === 0 || changes.some(Number.isNaN)
    ? NaN
    : median(changes);
}

export function compareJobs(
  before: Jobs[],
  after: Jobs[],
  limits: Limits,
  jobs: readonly LimitedJob[] = LIMITED_JOBS,
): Compared[] {
  return jobs.flatMap((job) =>
    MEASURES.filter((measure) =>
      (measure.jobs as readonly LimitedJob[]).includes(job),
    ).map(({ what, cost, phase, limit }) => {
      const costs = [before, after].map((runs) => runs.map((run) => run[job]));
      const [old, now] = costs.map((side) => side.map((run) => run?.[cost]));
      const [ran, runsNow] = costs.map((side) =>
        side.filter((run) => run !== undefined),
      );
      const accepted = limits.accepted
        .filter((entry) => entry.job === job)
        .reduce((sum, entry) => sum + (entry[limit] ?? 0), 0);
      return {
        job,
        what,
        runs: after.length,
        before: middle(old!) ?? 0,
        after: middle(now!) ?? 0,
        percent: medianChange(old!, now!),
        limit: limits[limit] + accepted,
        phase: phase && worstPhase(ran!, runsNow!, phase),
      };
    }),
  );
}

export const isWorse = (compared: Compared): boolean =>
  !(compared.percent <= compared.limit);

export const isWorthRepeating = (compared: Compared): boolean =>
  compared.percent > compared.limit && compared.what !== "index size";

const MOST_BY_CHANCE = 3;

export function jobsToRepeat(first: readonly Compared[]): LimitedJob[] {
  const jobs = new Set(first.filter(isWorthRepeating).map(({ job }) => job));
  return jobs.size > MOST_BY_CHANCE ? [] : [...jobs];
}

export const withRepeats = (
  first: readonly Compared[],
  repeats: readonly Compared[],
): Compared[] =>
  first.map(
    (compared) =>
      repeats.find(
        ({ job, what }) => job === compared.job && what === compared.what,
      ) ?? compared,
  );

export function describeWorse(
  repository: string,
  base: string,
  { job, what, runs, percent, limit, phase }: Compared,
): string {
  if (Number.isNaN(percent)) {
    return `${repository}, ${job}: no ${what} was measured on at least one side, so nothing can be compared with ${base}.`;
  }
  const where = phase === undefined ? "" : `, most in the phase ${phase}`;
  return `${repository}, ${job}: ${what} is ${percent.toFixed(1)} % above ${base} (limit ${limit} %, runs of each build: ${runs})${where}. If this is wanted, add it to "accepted" in ${LIMITS_FILE}.`;
}
