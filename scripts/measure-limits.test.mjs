import { expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  acceptedSince,
  compareJobs,
  describeWorse,
  isWorse,
  LIMITED_JOBS,
  LIMITS_FILE,
  parseLimits,
} from "./measure-limits";

const MB = 1024 * 1024;
const limits = { cpu_percent: 5, memory_percent: 8, accepted: [] };
const unchanged = Object.fromEntries(
  LIMITED_JOBS.map((job) => [job, { ms: 1, cpu_ms: 1, peak_memory_bytes: MB }]),
);
const index = (cpu, mb = 100, phases = { parse: 10, insert: 10 }) => ({
  ...unchanged,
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

it("names the phase whose memory grew most in the middle run", () => {
  const phases = (parse, insert) => ({ parse, insert });
  const [line] = worse(
    [100, 100, 100].map((mb) => index(100, mb, phases(100, 100))),
    [
      index(100, 120, phases(90, 110)),
      index(100, 120, phases(120, 110)),
      index(100, 120, phases(150, 110)),
    ],
  );

  expect(line).toContain("most in the phase parse");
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
  const otherOrder = { reason: "#1", cpu_percent: 10, job: "Full index" };
  expect(
    worse(...runs, acceptedSince({ ...now, accepted: [otherOrder] }, now)),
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

it.each([
  ["before", {}, { cpu_ms: undefined }],
  ["after", { cpu_ms: undefined }, {}],
  ["after, but 0", { cpu_ms: 0 }, {}],
])("fails when a job has no value %s the change", (_, after, before) => {
  const side = (values) => [
    { ...unchanged, "CLI: impact": { ...unchanged["CLI: impact"], ...values } },
  ];

  expect(worse(side(before), side(after))).toEqual([
    "tiny, CLI: impact: no CPU time was measured on at least one side, so nothing can be compared with abc.",
  ]);
});

it("fails when a limited job did not run at all", () => {
  const { "First `gate --base`": _, ...rest } = unchanged;

  expect(worse([rest], [rest])).toHaveLength(2);
});

const shipped = readFileSync(
  join(import.meta.dirname, "..", LIMITS_FILE),
  "utf8",
);

it("reads the limits of this repository", () => {
  expect(parseLimits(shipped)).toMatchObject({
    cpu_percent: 5,
    memory_percent: 8,
  });
});

const entry = { job: "CLI: impact", cpu_percent: 10, reason: "#1" };

it.each([
  ["an unknown key", { cpu_percentage: 5 }, "cpu_percentage"],
  ["a missing limit", { cpu_percent: undefined }, "cpu_percent"],
  ["a limit of 0", { memory_percent: 0 }, "memory_percent"],
  ["a limit as text", { cpu_percent: "5" }, "cpu_percent"],
  ["an unknown job", { accepted: [{ ...entry, job: "impact" }] }, "job"],
  ["no reason", { accepted: [{ ...entry, reason: " " }] }, "reason"],
  [
    "nothing accepted",
    { accepted: [{ ...entry, cpu_percent: undefined }] },
    "needs cpu_percent or memory_percent",
  ],
])("refuses a limits file with %s", (_, change, message) => {
  const text = JSON.stringify({ ...JSON.parse(shipped), ...change });

  expect(() => parseLimits(text)).toThrow(message);
});
