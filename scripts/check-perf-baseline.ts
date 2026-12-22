#!/usr/bin/env bun
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import type { IndexPerformanceReport } from "../src/application/types";
import { evaluatePerf } from "./perf-gate";
import type { PerfRow, PerfSamples } from "./perf-gate";

function setting(name: string, fallback: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isFinite(value) || value < 0) {
    console.error(`${name} must be a number (got ${process.env[name]})`);
    process.exit(2);
  }
  return value;
}

const RUNS = setting("CODEMAP_PERF_RUNS", 5);
if (!Number.isInteger(RUNS) || RUNS < 1) {
  console.error(`CODEMAP_PERF_RUNS must be a positive integer (got ${RUNS})`);
  process.exit(2);
}
// 25% threshold + 10ms noise floor gate real regressions, not jitter; docs/benchmark.md § Perf baseline.
const LIMITS = {
  regressionPct: setting("CODEMAP_PERF_REGRESSION_PCT", 25),
  noiseFloorMs: setting("CODEMAP_PERF_NOISE_FLOOR_MS", 10),
  /** Idle skip should stay well under full git churn; catches fallback to git log. */
  idleChurnMaxMs: setting("CODEMAP_PERF_IDLE_CHURN_MAX_MS", 50),
  clonesTimeRatioMax: setting("CODEMAP_PERF_CLONES_TIME_RATIO_MAX", 1.4),
  clonesDbRatioMax: setting("CODEMAP_PERF_CLONES_DB_RATIO_MAX", 1.4),
};

const REPO_ROOT = resolve(import.meta.dirname, "..");
const BASELINE = join(REPO_ROOT, "fixtures/benchmark/perf-baseline.json");

function run(cmd: string[], cwd: string): string {
  const result = Bun.spawnSync(cmd, { cwd });
  if (result.exitCode !== 0) {
    throw new Error(
      `${cmd.join(" ")} failed (exit ${result.exitCode}): ${result.stderr.toString()}`,
    );
  }
  return result.stdout.toString().trim();
}

function databaseBytes(stateDir: string): number {
  let total = 0;
  for (const suffix of ["", "-wal", "-shm"]) {
    const path = join(stateDir, "index.db" + suffix);
    if (existsSync(path)) total += statSync(path).size;
  }
  return total;
}

function indexOnce(options: {
  codeRoot: string;
  corpus: string;
  stateDir: string;
  full: boolean;
  clones?: boolean;
}): IndexPerformanceReport {
  const reportPath = `${options.stateDir}.json`;
  rmSync(reportPath, { force: true });
  const result = Bun.spawnSync(
    [
      process.execPath,
      join(options.codeRoot, "src/index.ts"),
      "--root",
      options.corpus,
      "--state-dir",
      options.stateDir,
      "--performance",
      ...(options.full ? ["--full"] : []),
      ...(options.clones ? ["--with-clones"] : []),
    ],
    {
      cwd: options.corpus,
      env: { ...process.env, CODEMAP_PERFORMANCE_JSON: reportPath },
    },
  );
  if (result.exitCode !== 0) {
    throw new Error(
      `indexer in ${options.codeRoot} failed (exit ${result.exitCode}): ${result.stderr.toString()}`,
    );
  }
  return JSON.parse(
    readFileSync(reportPath, "utf-8"),
  ) as IndexPerformanceReport;
}

function measureOnBaseTree(baseCommit: string): PerfSamples {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "codemap-perf-")));
  const baseRoot = join(scratch, "base");
  try {
    run(
      ["git", "worktree", "add", "--detach", baseRoot, baseCommit],
      REPO_ROOT,
    );
    const firewall = Bun.which("sfw");
    run(
      [
        ...(firewall ? [firewall] : []),
        "bun",
        "install",
        "--frozen-lockfile",
        "--ignore-scripts",
      ],
      baseRoot,
    );

    const sides = {
      base: { codeRoot: baseRoot, stateDir: join(scratch, "state-base") },
      current: {
        codeRoot: REPO_ROOT,
        stateDir: join(scratch, "state-current"),
      },
    };
    const samples: PerfSamples = {
      base: [],
      current: [],
      idleChurnMs: [],
      clonesOff: [],
      clonesOn: [],
      clonesOffDbBytes: [],
      clonesOnDbBytes: [],
    };
    for (let i = 0; i < RUNS; i++) {
      const order =
        i % 2 === 0
          ? (["base", "current"] as const)
          : (["current", "base"] as const);
      for (const side of order) {
        const report = indexOnce({
          ...sides[side],
          corpus: baseRoot,
          full: true,
        });
        samples[side].push(report);
        console.error(
          `  run ${i + 1}/${RUNS} ${side.padEnd(7)}: total_ms=${report.total_ms} parse_ms=${report.parse_ms} churn_ms=${report.churn_ms}`,
        );
      }
    }
    for (let i = 0; i < RUNS; i++) {
      const report = indexOnce({
        ...sides.current,
        corpus: baseRoot,
        full: false,
      });
      samples.idleChurnMs.push(report.churn_ms);
      console.error(`  idle ${i + 1}/${RUNS}: churn_ms=${report.churn_ms}`);
    }
    for (let i = 0; i < RUNS; i++) {
      const order =
        i % 2 === 0 ? (["off", "on"] as const) : (["on", "off"] as const);
      for (const mode of order) {
        const stateDir = join(scratch, `state-clones-${mode}-${i}`);
        rmSync(stateDir, { recursive: true, force: true });
        const report = indexOnce({
          codeRoot: REPO_ROOT,
          corpus: baseRoot,
          stateDir,
          full: true,
          clones: mode === "on",
        });
        const bytes = databaseBytes(stateDir);
        rmSync(stateDir, { recursive: true, force: true });
        rmSync(`${stateDir}.json`, { force: true });
        if (mode === "on") {
          samples.clonesOn.push(report);
          samples.clonesOnDbBytes.push(bytes);
        } else {
          samples.clonesOff.push(report);
          samples.clonesOffDbBytes.push(bytes);
        }
        console.error(
          `  clones ${i + 1}/${RUNS} ${mode.padEnd(3)}: total_ms=${report.total_ms} clones_ms=${report.clones_ms} db_bytes=${bytes}`,
        );
      }
    }
    return samples;
  } finally {
    Bun.spawnSync(["git", "worktree", "remove", "--force", baseRoot], {
      cwd: REPO_ROOT,
    });
    rmSync(scratch, { recursive: true, force: true });
  }
}

function change(row: PerfRow): string {
  if (row.base === null) return `max ${LIMITS.idleChurnMaxMs}`;
  if (row.base === 0) return row.current === 0 ? "0%" : "+∞%";
  const delta = ((row.current - row.base) / row.base) * 100;
  return `${delta >= 0 ? "+" : ""}${delta.toFixed(1)}%`;
}

function printRows(rows: PerfRow[]): void {
  console.log("┌───────────────────┬────────┬─────────┬─────────┬─────────┐");
  console.log("│ Phase             │   Base │ Current │   Delta │ Result  │");
  console.log("├───────────────────┼────────┼─────────┼─────────┼─────────┤");
  for (const row of rows) {
    console.log(
      `│ ${row.phase.padEnd(17)} │ ${String(row.base ?? "-").padStart(6)} │ ${String(row.current).padStart(7)} │ ${change(row).padStart(7)} │ ${row.verdict.padEnd(7)} │`,
    );
  }
  console.log("└───────────────────┴────────┴─────────┴─────────┴─────────┘");
}

function printRatioRows(rows: PerfRow[]): void {
  for (const row of rows) {
    const limit =
      row.phase === "clones_time_ratio"
        ? LIMITS.clonesTimeRatioMax
        : LIMITS.clonesDbRatioMax;
    console.log(
      `  ${row.phase.padEnd(17)} ${String(row.current).padStart(5)}×  (limit ${limit}×)  ${row.verdict}`,
    );
  }
}

function updateBaseline(): void {
  const commit = run(["git", "rev-parse", "HEAD"], REPO_ROOT);
  const onMain = Bun.spawnSync(
    ["git", "merge-base", "--is-ancestor", commit, "origin/main"],
    { cwd: REPO_ROOT },
  );
  if (onMain.exitCode !== 0) {
    console.error(
      `${commit.slice(0, 8)} is not on origin/main, so the weekly check may not find it. Merge first, then run this on main.`,
    );
    process.exit(2);
  }
  writeFileSync(BASELINE, JSON.stringify({ commit }, null, 2) + "\n");
  console.log(`Base commit ${commit} written to ${BASELINE}`);
}

function main(): void {
  if (process.argv.includes("--update")) return updateBaseline();

  const ref =
    process.env.CODEMAP_PERF_BASE ||
    (JSON.parse(readFileSync(BASELINE, "utf-8")) as { commit: string }).commit;
  const resolved = Bun.spawnSync(
    ["git", "rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
    { cwd: REPO_ROOT },
  );
  if (resolved.exitCode !== 0) {
    console.error(
      `Base commit ${ref} is not in this clone. Fetch the full history and retry.`,
    );
    process.exit(2);
  }
  const baseCommit = resolved.stdout.toString().trim();

  console.error(
    `Comparing the current code with ${baseCommit.slice(0, 8)}, ${RUNS} runs each…`,
  );
  const { rows, passed } = evaluatePerf(measureOnBaseTree(baseCommit), LIMITS);

  const phaseRows = rows.filter(
    (row) =>
      row.phase !== "clones_time_ratio" && row.phase !== "clones_db_ratio",
  );
  const ratioRows = rows.filter(
    (row) =>
      row.phase === "clones_time_ratio" || row.phase === "clones_db_ratio",
  );
  console.log(`\nFastest run per phase (ms), base ${baseCommit.slice(0, 8)}:`);
  printRows(phaseRows);
  console.log("\nClone cost ratios (median, clones on / clones off):");
  printRatioRows(ratioRows);
  console.log(
    `Fails when a phase is more than ${LIMITS.regressionPct}% and more than ${LIMITS.noiseFloorMs}ms slower than the base, or an idle run spends more than ${LIMITS.idleChurnMaxMs}ms on git churn.`,
  );
  console.log(
    `Clones ratio limits are ${LIMITS.clonesTimeRatioMax}× full index time and ${LIMITS.clonesDbRatioMax}× database size.`,
  );

  if (!passed) {
    const ratioFailed = ratioRows.some((row) => row.verdict === "REGRESS");
    console.error(
      `\nRegression detected. Fail.\n${
        ratioFailed
          ? "For the clones ratio rows, moving the base does not help: make the clone pass cheaper, or change the limit in scripts/check-perf-baseline.ts and docs/benchmark.md."
          : "If the slowdown is intentional, merge it, then run `bun run check:perf-baseline:update` on main."
      }`,
    );
    process.exit(1);
  }
  console.log("\nNo regressions.");
}

main();
