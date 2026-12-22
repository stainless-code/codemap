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
  clonesOff: IndexPerformanceReport[];
  clonesOn: IndexPerformanceReport[];
  clonesOffDbBytes: number[];
  clonesOnDbBytes: number[];
}

export interface PerfLimits {
  regressionPct: number;
  noiseFloorMs: number;
  idleChurnMaxMs: number;
  clonesTimeRatioMax: number;
  clonesDbRatioMax: number;
}

export interface PerfRow {
  phase: Phase | "churn_idle_ms" | "clones_time_ratio" | "clones_db_ratio";
  base: number | null;
  current: number;
  verdict: "ok" | "REGRESS";
  reason?: "clones_skipped" | "db_missing";
}

function fastest(reports: IndexPerformanceReport[], phase: Phase): number {
  return Math.min(...reports.map((report) => report[phase]));
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1]! + sorted[mid]!) / 2
    : sorted[mid]!;
}

function ratioRow(
  phase: "clones_time_ratio" | "clones_db_ratio",
  onValues: number[],
  offValues: number[],
  max: number,
): PerfRow {
  const on = median(onValues);
  const off = median(offValues);
  const ratio = off === 0 ? (on === 0 ? 1 : Infinity) : on / off;
  return {
    phase,
    base: 1,
    current: Number.isFinite(ratio) ? Number(ratio.toFixed(3)) : ratio,
    verdict: ratio > max ? "REGRESS" : "ok",
  };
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
  const clonesTimeRow = ratioRow(
    "clones_time_ratio",
    samples.clonesOn.map((report) => report.total_ms),
    samples.clonesOff.map((report) => report.total_ms),
    limits.clonesTimeRatioMax,
  );
  if (
    samples.clonesOn.length === 0 ||
    samples.clonesOn.some((report) => report.clones_ms <= 0)
  ) {
    clonesTimeRow.verdict = "REGRESS";
    clonesTimeRow.reason = "clones_skipped";
  }
  const clonesDbRow = ratioRow(
    "clones_db_ratio",
    samples.clonesOnDbBytes,
    samples.clonesOffDbBytes,
    limits.clonesDbRatioMax,
  );
  if (
    samples.clonesOnDbBytes.length === 0 ||
    samples.clonesOffDbBytes.length === 0 ||
    samples.clonesOnDbBytes.some((bytes) => bytes <= 0) ||
    samples.clonesOffDbBytes.some((bytes) => bytes <= 0)
  ) {
    clonesDbRow.verdict = "REGRESS";
    clonesDbRow.reason = "db_missing";
  }
  rows.push(clonesTimeRow, clonesDbRow);
  return { rows, passed: rows.every((row) => row.verdict === "ok") };
}

export function failureAdvice(rows: PerfRow[]): string[] {
  const failed = rows.filter((row) => row.verdict === "REGRESS");
  const lines: string[] = [];
  if (failed.some((row) => row.reason === "clones_skipped")) {
    lines.push(
      "The clone pass did not run in at least one clones-on run (clones_ms was 0 or missing).",
    );
  }
  if (failed.some((row) => row.reason === "db_missing")) {
    lines.push(
      "No database file was found in at least one clones run (index.db size was 0 or missing).",
    );
  }
  if (
    failed.some(
      (row) =>
        (row.phase === "clones_time_ratio" ||
          row.phase === "clones_db_ratio") &&
        !row.reason,
    )
  ) {
    lines.push(
      "For the clones ratio rows, moving the base does not help: make the clone pass cheaper, or change the limit in scripts/check-perf-baseline.ts and docs/benchmark.md.",
    );
  }
  if (
    failed.some(
      (row) =>
        row.phase !== "clones_time_ratio" && row.phase !== "clones_db_ratio",
    )
  ) {
    lines.push(
      "If the slowdown is intentional, merge it, then run `bun run check:perf-baseline:update` on main.",
    );
  }
  return lines;
}
