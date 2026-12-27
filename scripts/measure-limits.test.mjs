import { expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  acceptedSince,
  compareJobs,
  describeWorse,
  isWorse,
  isWorthRepeating,
  jobsToRepeat,
  LIMITED_JOBS,
  LIMITS_FILE,
  parseLimits,
  withRepeats,
} from "./measure-limits";

const MB = 1024 * 1024;
const limits = {
  cpu_percent: 5,
  memory_percent: 8,
  index_size_percent: 2,
  accepted: [],
};
const unchanged = Object.fromEntries(
  LIMITED_JOBS.map((job) => [
    job,
    { ms: 1, cpu_ms: 1, peak_memory_bytes: MB, index_bytes: 100 * MB },
  ]),
);
const index = (cpu, mb = 100, phases = { parse: 10, insert: 10 }) => ({
  ...unchanged,
  "Full index": {
    ms: cpu,
    cpu_ms: cpu,
    peak_memory_bytes: mb * MB,
    index_bytes: 100 * MB,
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

it("compares runs that were made one after the other", () => {
  const before = [index(100), index(200), index(300)];

  expect(worse(before, [index(104), index(208), index(312)])).toEqual([]);
  expect(worse(before, [index(106), index(212), index(318)])).toHaveLength(1);
});

it("takes the median change, so one disturbed run changes nothing", () => {
  expect(
    worse(
      [index(100), index(140), index(100)],
      [index(104), index(104), index(190)],
    ),
  ).toEqual([]);
});

it("names the job, the growth, the limit, the phase and the way to accept it", () => {
  const [line, ...others] = worse(
    [index(100)],
    [index(110, 100, { parse: 11, insert: 19 })],
  );

  expect(others).toEqual([]);
  expect(line).toStartWith(
    "tiny, Full index: CPU time is 10.0 % above abc (limit 5 %, runs of each build: 1), most in the phase insert.",
  );
  expect(line).toContain('"accepted" in fixtures/benchmark/speed-limits.json.');
});

it("fails for memory alone", () => {
  const [line, ...others] = worse(
    [index(100, 80), index(100, 100), index(100, 101)],
    [index(100, 92), index(100, 115), index(100, 130)],
  );

  expect(others).toEqual([]);
  expect(line).toStartWith(
    "tiny, Full index: peak memory is 15.0 % above abc (limit 8 %, runs of each build: 3)",
  );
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

const stored = (mb) => ({
  ...unchanged,
  "Full index": { ...unchanged["Full index"], index_bytes: mb * MB },
});

it("fails for an index that is 5 % larger, without a repeat", () => {
  const larger = compareJobs([stored(100)], [stored(105)], limits).filter(
    isWorse,
  );

  expect(larger.map((job) => describeWorse("tiny", "abc", job))).toEqual([
    'tiny, Full index: index size is 5.0 % above abc (limit 2 %, runs of each build: 1). If this is wanted, add it to "accepted" in fixtures/benchmark/speed-limits.json.',
  ]);
  expect(larger.some(isWorthRepeating)).toBe(false);
  const entry = { job: "Full index", index_size_percent: 4, reason: "#1" };
  expect(
    worse([stored(100)], [stored(105)], { ...limits, accepted: [entry] }),
  ).toEqual([]);
});

const slower = (...jobs) => ({
  ...unchanged,
  ...Object.fromEntries(
    jobs.map((job) => [job, { ...unchanged[job], cpu_ms: 2 }]),
  ),
});
const compareWith = (after, ...jobs) =>
  compareJobs([unchanged], [after], limits, ...jobs);

it("counts time and memory of a repeated job, whatever was over the limit first", () => {
  const job = "CLI: impact";
  const first = compareWith(slower(job));
  expect(jobsToRepeat(first)).toEqual([job]);

  const heavier = { ...unchanged[job], peak_memory_bytes: 2 * MB };
  const repeat = compareWith({ ...unchanged, [job]: heavier }, [job]);
  expect(
    withRepeats(first, repeat)
      .filter(isWorse)
      .map((compared) => [compared.job, compared.what]),
  ).toEqual([[job, "peak memory"]]);
});

it("repeats nothing when more than three jobs are over the limit", () => {
  const { length } = jobsToRepeat(
    compareWith(slower(...LIMITED_JOBS.slice(0, 3))),
  );
  expect(length).toBe(3);
  const first = compareWith(slower(...LIMITED_JOBS.slice(0, 4)));
  expect(jobsToRepeat(first)).toEqual([]);
  expect(withRepeats(first, []).filter(isWorse)).toHaveLength(4);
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
    index_size_percent: 2,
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
    "needs cpu_percent, memory_percent or index_size_percent",
  ],
  [
    "an index size for a job that writes no whole index",
    { accepted: [{ ...entry, index_size_percent: 3 }] },
    'index_size_percent belongs to the job "Full index"',
  ],
])("refuses a limits file with %s", (_, change, message) => {
  const text = JSON.stringify({ ...JSON.parse(shipped), ...change });

  expect(() => parseLimits(text)).toThrow(message);
});
