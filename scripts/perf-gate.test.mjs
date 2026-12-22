import { describe, expect, it } from "bun:test";

import { evaluatePerf, failureAdvice } from "./perf-gate";

const limits = {
  regressionPct: 25,
  noiseFloorMs: 10,
  idleChurnMaxMs: 50,
  clonesTimeRatioMax: 1.4,
  clonesDbRatioMax: 1.4,
};

function run(overrides = {}) {
  return {
    collect_ms: 16,
    parse_ms: 800,
    insert_ms: 400,
    index_create_ms: 200,
    bindings_ms: 240,
    module_cycles_ms: 2,
    re_export_chains_ms: 2,
    heritage_ms: 20,
    clones_ms: 0,
    churn_ms: 120,
    total_ms: 2000,
    slowest_files: [],
    ...overrides,
  };
}

const steady = [run(), run(), run()];
const steadyOn = [
  run({ clones_ms: 100 }),
  run({ clones_ms: 100 }),
  run({ clones_ms: 100 }),
];

function evaluate({
  base,
  current,
  idleChurnMs = [1, 2, 1],
  clonesOff = steady,
  clonesOn = steadyOn,
  clonesOffDbBytes = [100, 100, 100],
  clonesOnDbBytes = [100, 100, 100],
}) {
  const result = evaluatePerf(
    {
      base,
      current,
      idleChurnMs,
      clonesOff,
      clonesOn,
      clonesOffDbBytes,
      clonesOnDbBytes,
    },
    limits,
  );
  return {
    passed: result.passed,
    slow: result.rows
      .filter((row) => row.verdict === "REGRESS")
      .map((row) => row.phase),
    advice: failureAdvice(result.rows),
  };
}

describe("evaluatePerf", () => {
  it("passes when the machine stalls on most of the current runs", () => {
    const stalled = run({ total_ms: 5800 });

    expect(
      evaluate({ base: steady, current: [stalled, run(), stalled] }),
    ).toMatchObject({ passed: true, slow: [] });
  });

  it("fails a phase that is more than 25% over the base in every run", () => {
    expect(
      evaluate({
        base: steady,
        current: [
          run({ total_ms: 2600 }),
          run({ total_ms: 3400 }),
          run({ total_ms: 2700 }),
        ],
      }),
    ).toMatchObject({ passed: false, slow: ["total_ms"] });
  });

  it("passes at exactly 25% over the base", () => {
    const current = run({ total_ms: 2500 });

    expect(
      evaluate({ base: steady, current: [current, current, current] }),
    ).toMatchObject({ passed: true, slow: [] });
  });

  it("ignores a large percentage that is only a few milliseconds", () => {
    const current = run({ collect_ms: 26 });

    expect(
      evaluate({ base: steady, current: [current, current, current] }),
    ).toMatchObject({ passed: true, slow: [] });
  });

  it("fails a tiny phase that becomes slow", () => {
    const base = run({ bindings_ms: 2 });
    const current = run({ bindings_ms: 200 });

    expect(
      evaluate({
        base: [base, base, base],
        current: [current, current, current],
      }),
    ).toMatchObject({ passed: false, slow: ["bindings_ms"] });
  });

  it("fails an idle run that reads the git log again", () => {
    expect(
      evaluate({
        base: steady,
        current: steady,
        idleChurnMs: [230, 260, 250],
      }),
    ).toMatchObject({ passed: false, slow: ["churn_idle_ms"] });
  });

  it("fails when clones on makes a full index more than 40% slower", () => {
    const slow = run({ total_ms: 2900, clones_ms: 900 });

    expect(
      evaluate({
        base: steady,
        current: steady,
        clonesOn: [slow, slow, slow],
      }),
    ).toMatchObject({ passed: false, slow: ["clones_time_ratio"] });
  });

  it("ignores a single stalled clones-on run", () => {
    const slow = run({ total_ms: 5000, clones_ms: 3000 });

    expect(
      evaluate({
        base: steady,
        current: steady,
        clonesOn: [slow, run({ clones_ms: 100 }), run({ clones_ms: 100 })],
      }),
    ).toMatchObject({ passed: true, slow: [] });
  });

  it("fails when a clones-on run did not run the clone pass", () => {
    const skipped = run({ clones_ms: 0 });
    const result = evaluate({
      base: steady,
      current: steady,
      clonesOn: [run({ clones_ms: 100 }), skipped, run({ clones_ms: 100 })],
    });
    const advice = result.advice.join("\n");

    expect(result.passed).toBe(false);
    expect(result.slow).toEqual(["clones_time_ratio"]);
    expect(advice).toContain("did not run");
    expect(advice).not.toContain("make the clone pass cheaper");
  });

  it("keeps phase advice when a phase and skipped clone pass fail", () => {
    const slow = run({ total_ms: 2600 });
    const skipped = run({ clones_ms: 0 });
    const result = evaluate({
      base: steady,
      current: [slow, slow, slow],
      clonesOn: [run({ clones_ms: 100 }), skipped, run({ clones_ms: 100 })],
    });
    const advice = result.advice.join("\n");

    expect(result.passed).toBe(false);
    expect(result.slow).toEqual(["total_ms", "clones_time_ratio"]);
    expect(advice).toContain("did not run");
    expect(advice).not.toContain("make the clone pass cheaper");
    expect(advice).toContain("check:perf-baseline:update");
  });

  it("fails when clones on makes the database more than 40% bigger", () => {
    expect(
      evaluate({
        base: steady,
        current: steady,
        clonesOffDbBytes: [1000, 1000, 1000],
        clonesOnDbBytes: [1401, 1401, 1401],
      }),
    ).toMatchObject({ passed: false, slow: ["clones_db_ratio"] });
  });

  it("fails when no database file was found", () => {
    const result = evaluate({
      base: steady,
      current: steady,
      clonesOffDbBytes: [0, 0, 0],
      clonesOnDbBytes: [0, 0, 0],
    });
    const advice = result.advice.join("\n");

    expect(result.passed).toBe(false);
    expect(result.slow).toEqual(["clones_db_ratio"]);
    expect(advice).toContain("No database file");
    expect(advice).not.toContain("make the clone pass cheaper");
  });
});
