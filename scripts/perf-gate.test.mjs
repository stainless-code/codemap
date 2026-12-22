import { describe, expect, it } from "bun:test";

import { evaluatePerf } from "./perf-gate";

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
  };
}

describe("evaluatePerf", () => {
  it("passes when the machine stalls on most of the current runs", () => {
    const stalled = run({ total_ms: 5800 });

    expect(
      evaluate({ base: steady, current: [stalled, run(), stalled] }),
    ).toEqual({ passed: true, slow: [] });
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
    ).toEqual({ passed: false, slow: ["total_ms"] });
  });

  it("passes at exactly 25% over the base", () => {
    const current = run({ total_ms: 2500 });

    expect(
      evaluate({ base: steady, current: [current, current, current] }),
    ).toEqual({ passed: true, slow: [] });
  });

  it("ignores a large percentage that is only a few milliseconds", () => {
    const current = run({ collect_ms: 26 });

    expect(
      evaluate({ base: steady, current: [current, current, current] }),
    ).toEqual({ passed: true, slow: [] });
  });

  it("fails a tiny phase that becomes slow", () => {
    const base = run({ bindings_ms: 2 });
    const current = run({ bindings_ms: 200 });

    expect(
      evaluate({
        base: [base, base, base],
        current: [current, current, current],
      }),
    ).toEqual({ passed: false, slow: ["bindings_ms"] });
  });

  it("fails an idle run that reads the git log again", () => {
    expect(
      evaluate({
        base: steady,
        current: steady,
        idleChurnMs: [230, 260, 250],
      }),
    ).toEqual({ passed: false, slow: ["churn_idle_ms"] });
  });

  it("fails when clones on makes a full index more than 40% slower", () => {
    const slow = run({ total_ms: 2900, clones_ms: 900 });

    expect(
      evaluate({
        base: steady,
        current: steady,
        clonesOn: [slow, slow, slow],
      }),
    ).toEqual({ passed: false, slow: ["clones_time_ratio"] });
  });

  it("ignores a single stalled clones-on run", () => {
    const slow = run({ total_ms: 5000, clones_ms: 3000 });

    expect(
      evaluate({
        base: steady,
        current: steady,
        clonesOn: [slow, run({ clones_ms: 100 }), run({ clones_ms: 100 })],
      }),
    ).toEqual({ passed: true, slow: [] });
  });

  it("fails when a clones-on run did not run the clone pass", () => {
    const skipped = run({ total_ms: 2900, clones_ms: 0 });

    expect(
      evaluate({
        base: steady,
        current: steady,
        clonesOn: [skipped, skipped, skipped],
      }),
    ).toEqual({ passed: false, slow: ["clones_time_ratio"] });
  });

  it("fails when clones on makes the database more than 40% bigger", () => {
    expect(
      evaluate({
        base: steady,
        current: steady,
        clonesOffDbBytes: [1000, 1000, 1000],
        clonesOnDbBytes: [1401, 1401, 1401],
      }),
    ).toEqual({ passed: false, slow: ["clones_db_ratio"] });
  });
});
