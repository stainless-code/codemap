import { isDeepStrictEqual } from "node:util";

import { z } from "zod";

import { lowest, median } from "./measure-process";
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

const percent = z.number().positive();

const limitsSchema = z.strictObject({
  how_to_change: z.string(),
  cpu_percent: percent,
  memory_percent: percent,
  accepted: z.array(
    z
      .strictObject({
        job: z.enum(LIMITED_JOBS),
        cpu_percent: percent.optional(),
        memory_percent: percent.optional(),
        reason: z.string().trim().min(1),
      })
      .refine(
        (entry) => (entry.cpu_percent ?? entry.memory_percent) !== undefined,
        "needs cpu_percent or memory_percent",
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
  return LIMITED_JOBS.flatMap((job) =>
    MEASURES.map(({ what, cost, phase, limit, summarize }) => {
      const sides = [before, after].map((runs) =>
        runs.map((jobs) => jobs[job]).filter((found) => found !== undefined),
      );
      const [old, now] = sides.map(
        (costs) => summarize(costs.map((found) => found[cost])) ?? 0,
      );
      const accepted = limits.accepted
        .filter((entry) => entry.job === job)
        .reduce((sum, entry) => sum + (entry[limit] ?? 0), 0);
      return {
        job,
        what,
        before: old!,
        after: now!,
        percent: old! > 0 && now! > 0 ? (now! / old! - 1) * 100 : NaN,
        limit: limits[limit] + accepted,
        phase: worstPhase(sides[0]!, sides[1]!, phase),
      };
    }),
  );
}

export const isWorse = (compared: Compared): boolean =>
  !(compared.percent <= compared.limit);

export function describeWorse(
  repository: string,
  base: string,
  { job, what, percent, limit, phase }: Compared,
): string {
  if (Number.isNaN(percent)) {
    return `${repository}, ${job}: no ${what} was measured on at least one side, so nothing can be compared with ${base}.`;
  }
  const where = phase === undefined ? "" : `, most in the phase ${phase}`;
  return `${repository}, ${job}: ${percent.toFixed(1)} % more ${what} than ${base} (limit ${limit} %)${where}. If this is wanted, add it to "accepted" in ${LIMITS_FILE}.`;
}
