import type { IndexPerformanceReport } from "../src/application/types";

const COMPARED_PHASES = [
  "collect_ms",
  "parse_ms",
  "insert_ms",
  "index_create_ms",
  "bindings_ms",
  "churn_ms",
  "total_ms",
] as const;

type Phase = (typeof COMPARED_PHASES)[number];

export interface PerfSamples {
  base: IndexPerformanceReport[];
  current: IndexPerformanceReport[];
  idleChurnMs: number[];
}

export interface PerfLimits {
  regressionPct: number;
  noiseFloorMs: number;
  idleChurnMaxMs: number;
}

export interface PerfRow {
  phase: Phase | "churn_idle_ms";
  base: number | null;
  current: number;
  verdict: "ok" | "REGRESS";
}

function fastest(reports: IndexPerformanceReport[], phase: Phase): number {
  return Math.min(...reports.map((report) => report[phase]));
}

export function evaluatePerf(
  samples: PerfSamples,
  limits: PerfLimits,
): { rows: PerfRow[]; passed: boolean } {
  const rows: PerfRow[] = COMPARED_PHASES.map((phase) => {
    const base = fastest(samples.base, phase);
    const current = fastest(samples.current, phase);
    const slower =
      current > base * (1 + limits.regressionPct / 100) &&
      current - base > limits.noiseFloorMs;
    return { phase, base, current, verdict: slower ? "REGRESS" : "ok" };
  });
  const idle = Math.min(...samples.idleChurnMs);
  rows.push({
    phase: "churn_idle_ms",
    base: null,
    current: idle,
    verdict: idle > limits.idleChurnMaxMs ? "REGRESS" : "ok",
  });
  return { rows, passed: rows.every((row) => row.verdict === "ok") };
}
