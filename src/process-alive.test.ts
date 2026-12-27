import { expect, it } from "bun:test";

import { isProcessAlive } from "./process-alive";

it("knows a running process, also one of another user", () => {
  expect(isProcessAlive(process.pid)).toBe(true);
  if (process.platform !== "win32") expect(isProcessAlive(1)).toBe(true);
});

it("knows that a process is gone", () => {
  expect(isProcessAlive(2_147_483_647)).toBe(false);
  expect(isProcessAlive(0)).toBe(false);
  expect(isProcessAlive(Number.NaN)).toBe(false);
});
