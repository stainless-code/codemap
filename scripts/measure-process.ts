import { readFileSync } from "node:fs";

import { processTreeBytes } from "../src/memory-sampler";

const SAMPLE_EVERY_MS = 100;

export interface Cost {
  ms: number;
  cpu_ms?: number;
  peak_memory_bytes?: number;
  index_bytes?: number;
  phases?: Record<string, Cost>;
}

export function lowest(values: (number | undefined)[]): number | undefined {
  const known = values.filter((value) => value !== undefined);
  return known.length === 0 ? undefined : Math.min(...known);
}

export function highest(values: (number | undefined)[]): number | undefined {
  const known = values.filter((value) => value !== undefined);
  return known.length === 0 ? undefined : Math.max(...known);
}

export function middle(values: (number | undefined)[]): number | undefined {
  const known = values.filter((value) => value !== undefined);
  return known.length === 0 ? undefined : median(known);
}

export function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[middle]!
    : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

export function watchMemory(pid: number) {
  let peak: number | undefined;
  const sample = (): void => {
    peak = highest([peak, processTreeBytes(pid)]);
  };
  const timer = setInterval(sample, SAMPLE_EVERY_MS);
  return {
    peak: () => peak,
    stop: () => clearInterval(timer),
    takePeak(): number | undefined {
      sample();
      const taken = peak;
      peak = undefined;
      return taken;
    },
  };
}

export function failureReason(stderr: string, exit: string): string {
  if (/out of memory|cannot allocate memory/i.test(stderr)) {
    return "out of memory";
  }
  if (exit === "SIGKILL") return "killed (SIGKILL), perhaps out of memory";
  return `failed (${exit})`;
}

export function readReport(path: string): Record<string, unknown> {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch {
    return {};
  }
}

export function phaseCosts(
  report: Record<string, unknown>,
  totalMs: number,
): Record<string, Cost> {
  const peaks = report.peak_memory_bytes as Record<string, number> | undefined;
  const phases: Record<string, Cost> = {};
  let rest = totalMs;
  for (const [key, value] of Object.entries(report)) {
    const phase = /^(.+)_ms$/.exec(key)?.[1];
    if (phase === undefined || ["total", "run", "other"].includes(phase)) {
      continue;
    }
    phases[phase] = {
      ms: Number(value),
      peak_memory_bytes: peaks?.[phase] || undefined,
    };
    rest -= Number(value);
  }
  phases.other = { ms: rest, peak_memory_bytes: peaks?.other || undefined };
  return phases;
}
