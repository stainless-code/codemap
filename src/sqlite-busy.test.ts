import { expect, test } from "bun:test";

import { retrySqliteBusy } from "./sqlite-busy";

const busy = Object.assign(new Error("database is locked"), {
  code: "SQLITE_BUSY",
});

test.each([
  [0, [20, 40, 80]],
  [0.999, [39, 79, 159]],
] as const)(
  "bounds busy retries and jitter with random value %s",
  (random, expected) => {
    let attempts = 0;
    const delays: number[] = [];
    try {
      retrySqliteBusy(
        "BEGIN IMMEDIATE",
        () => {
          attempts++;
          throw busy;
        },
        { wait: (ms) => delays.push(ms), random: () => random },
      );
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
      expect(error).toHaveProperty("cause", busy);
      expect(error).toHaveProperty(
        "message",
        expect.stringContaining(
          "SQLITE_BUSY) during BEGIN IMMEDIATE after 4 attempts",
        ),
      );
    }
    expect(attempts).toBe(4);
    expect(delays).toEqual([...expected]);
  },
);

test("returns the result when the next attempt succeeds", () => {
  let attempts = 0;
  expect(
    retrySqliteBusy(
      "statement",
      () => {
        if (++attempts === 1) throw busy;
        return 42;
      },
      { wait: () => {} },
    ),
  ).toBe(42);
  expect(attempts).toBe(2);
});

test.each([
  [busy, false],
  [
    Object.assign(new Error("stale snapshot"), {
      code: "SQLITE_BUSY_SNAPSHOT",
    }),
    true,
  ],
] as const)("preserves errors that cannot be retried", (error, canRetry) => {
  expect(() =>
    retrySqliteBusy(
      "statement",
      () => {
        throw error;
      },
      { canRetry: () => canRetry, wait: () => expect.unreachable() },
    ),
  ).toThrow(error);
});
