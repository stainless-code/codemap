import { describe, expect, it } from "bun:test";

import { evaluatePerf } from "./perf-gate";

const limits = { regressionPct: 25, noiseFloorMs: 10, idleChurnMaxMs: 50 };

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
    churn_ms: 120,
    total_ms: 2000,
    slowest_files: [],
    ...overrides,
  };
}

function evaluate({ base, current, idleChurnMs = [1, 2, 1] }) {
  const result = evaluatePerf({ base, current, idleChurnMs }, limits);
  return {
    passed: result.passed,
    slow: result.rows
      .filter((row) => row.verdict === "REGRESS")
      .map((row) => row.phase),
  };
}

const steady = [run(), run(), run()];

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
});
