import { expect, it } from "bun:test";

import {
  acceptedSince,
  compareJobs,
  describeWorse,
  isWorse,
} from "./measure-limits";

const MB = 1024 * 1024;
const limits = { cpu_percent: 5, memory_percent: 8, accepted: [] };
const index = (cpu, mb = 100, phases = { parse: 10, insert: 10 }) => ({
  "Full index": {
    ms: cpu,
    cpu_ms: cpu,
    peak_memory_bytes: mb * MB,
    phases: Object.fromEntries(
      Object.entries(phases).map(([phase, ms]) => [
        phase,
        { ms, peak_memory_bytes: ms * MB },
      ]),
    ),
  },
});
const worse = (before, after, allowed = limits) =>
  compareJobs(before, after, allowed)
    .filter(isWorse)
    .map((job) => describeWorse("tiny", "abc", job));

it("compares the fastest runs, so one disturbed run changes nothing", () => {
  expect(worse([index(100), index(140)], [index(190), index(104)])).toEqual([]);
});

it("names the job, the growth, the limit, the phase and the way to accept it", () => {
  const [line, ...others] = worse(
    [index(100)],
    [index(110, 100, { parse: 11, insert: 19 })],
  );

  expect(others).toEqual([]);
  expect(line).toStartWith(
    "tiny, Full index: 10.0 % more CPU time than abc (limit 5 %), most in the phase insert.",
  );
  expect(line).toContain('"accepted" in fixtures/benchmark/speed-limits.json.');
});

it("fails for memory alone", () => {
  const [line, ...others] = worse(
    [index(100, 80), index(100, 100), index(100, 101)],
    [index(100, 115), index(100, 114), index(100, 130)],
  );

  expect(others).toEqual([]);
  expect(line).toStartWith("tiny, Full index: 15.0 % more peak memory");
});

it("adds an accepted slowdown to the limit of its job until the base has it", () => {
  const entry = { job: "Full index", cpu_percent: 10, reason: "#1" };
  const now = { ...limits, accepted: [entry] };
  const runs = [[index(100)], [index(112)]];

  expect(worse(...runs, acceptedSince(undefined, now))).toEqual([]);
  expect(worse(...runs, acceptedSince(limits, now))).toEqual([]);
  expect(worse(...runs, acceptedSince(now, now))).toHaveLength(1);
  expect(
    worse([index(100)], [index(116)], acceptedSince(limits, now)),
  ).toHaveLength(1);
  expect(
    worse(
      ...runs,
      acceptedSince(limits, {
        ...now,
        accepted: [{ ...entry, job: "CLI: impact" }],
      }),
    ),
  ).toHaveLength(1);
});
