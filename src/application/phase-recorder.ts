import { renameSync, writeFileSync } from "node:fs";

import { startMemorySampler } from "../memory-sampler";
import type { ParsedFile } from "../parsed-types";
import type { IndexPerformanceReport } from "./types";

export const INDEX_PHASES = [
  "collect",
  "parse",
  "insert",
  "index_create",
  "bindings",
  "module_cycles",
  "re_export_chains",
  "heritage",
  "calls",
  "clones",
  "churn",
  "stats",
  "commit",
  "other",
] as const;

export type IndexPhase = (typeof INDEX_PHASES)[number];

const START_PHASE: IndexPhase = "other";

function eachPhase<T>(value: (phase: IndexPhase) => T): Record<IndexPhase, T> {
  return Object.fromEntries(
    INDEX_PHASES.map((phase) => [phase, value(phase)]),
  ) as Record<IndexPhase, T>;
}

const PHASE_NOTES: Partial<Record<IndexPhase, string>> = {
  collect: "file glob",
  parse: "workers",
  insert: "bulk SQL",
  index_create: "B-tree build",
  bindings: "resolveBindings + persist",
  module_cycles: "persistModuleCycles",
  re_export_chains: "persistReExportChains",
  heritage: "resolveTypeHeritage + persist",
  calls: "call targets",
  clones: "persistCloneDetection",
  churn: "Git history",
  stats: "row counts + resolution coverage",
  commit: "publish the rebuild",
};

export function printPerformanceReport(report: IndexPerformanceReport): void {
  const megabytes = (bytes: number) => Math.round(bytes / 1024 / 1024);
  const line = (name: string, ms: number, peak: number, note?: string) =>
    console.log(
      `    ${`${name}:`.padEnd(18)}${String(ms).padStart(7)}${String(megabytes(peak)).padStart(9)} MB${note ? `  (${note})` : ""}`,
    );
  console.log(`  Performance breakdown (ms) and peak memory`);
  for (const phase of INDEX_PHASES) {
    line(
      phase,
      report[`${phase}_ms`],
      report.peak_memory_bytes[phase],
      PHASE_NOTES[phase],
    );
  }
  line(
    "run",
    report.run_ms,
    Math.max(...Object.values(report.peak_memory_bytes)),
    "all phases",
  );
  if (report.slowest_files.length > 0) {
    console.log(
      `  Top ${report.slowest_files.length} slowest files (parse ms)`,
    );
    for (const file of report.slowest_files) {
      console.log(`    ${String(file.parse_ms).padStart(5)}  ${file.path}`);
    }
  }
  console.log();
}

/**
 * Splits an index run into phases for `--performance`: exactly one phase is
 * active at any time, so their times add up to the whole run.
 */
export class PhaseRecorder {
  #slowestFiles: IndexPerformanceReport["slowest_files"] = [];
  readonly #ms = eachPhase(() => 0);
  readonly #sampler = startMemorySampler(
    INDEX_PHASES.length,
    INDEX_PHASES.indexOf(START_PHASE),
  );
  #phase: IndexPhase = START_PHASE;
  #since = performance.now();
  #reportPath = process.env.CODEMAP_PERFORMANCE_JSON;

  constructor() {
    this.#writeReport({ unfinished_phase: START_PHASE });
  }

  enter(phase: IndexPhase): void {
    this.#closePhase();
    this.#phase = phase;
    this.#sampler.use(INDEX_PHASES.indexOf(phase));
    this.#writeReport({ unfinished_phase: phase });
  }

  addParsed(files: readonly ParsedFile[]): void {
    for (const { relPath, parseMs } of files) {
      if (parseMs === undefined) continue;
      this.#slowestFiles.push({
        path: relPath,
        parse_ms: Math.round(parseMs),
      });
    }
    this.#slowestFiles.sort((a, b) => b.parse_ms - a.parse_ms);
    this.#slowestFiles.length = Math.min(this.#slowestFiles.length, 10);
  }

  finish(totalMs: number): IndexPerformanceReport {
    this.#closePhase();
    const ms = eachPhase((phase) => Math.round(this.#ms[phase]));
    const report: IndexPerformanceReport = {
      collect_ms: ms.collect,
      parse_ms: ms.parse,
      insert_ms: ms.insert,
      index_create_ms: ms.index_create,
      bindings_ms: ms.bindings,
      module_cycles_ms: ms.module_cycles,
      re_export_chains_ms: ms.re_export_chains,
      heritage_ms: ms.heritage,
      calls_ms: ms.calls,
      clones_ms: ms.clones,
      churn_ms: ms.churn,
      stats_ms: ms.stats,
      commit_ms: ms.commit,
      other_ms: ms.other,
      run_ms: Object.values(ms).reduce((sum, value) => sum + value, 0),
      total_ms: totalMs,
      peak_memory_bytes: eachPhase((phase) =>
        this.#sampler.peak(INDEX_PHASES.indexOf(phase)),
      ),
      slowest_files: this.#slowestFiles,
    };
    this.#writeReport(report);
    return report;
  }

  stop(): void {
    this.#sampler.stop();
  }

  #closePhase(): void {
    const now = performance.now();
    this.#ms[this.#phase] += now - this.#since;
    this.#since = now;
  }

  /** Replaces the file in one step, so that a killed run leaves a readable one. */
  #writeReport(content: object): void {
    if (!this.#reportPath) return;
    try {
      const next = `${this.#reportPath}.tmp`;
      writeFileSync(next, JSON.stringify(content, null, 2));
      renameSync(next, this.#reportPath);
    } catch (err) {
      console.error(
        `[performance] failed to write ${this.#reportPath}: ${err instanceof Error ? err.message : err}`,
      );
      this.#reportPath = undefined;
    }
  }
}
