import { expect, it, spyOn } from "bun:test";

import { isProcessAlive } from "./process-alive";

it("knows whether a process runs", () => {
  expect(isProcessAlive(process.pid)).toBe(true);
  expect(isProcessAlive(2_147_483_647)).toBe(false);
  expect(isProcessAlive(0)).toBe(false);
  expect(isProcessAlive(Number.NaN)).toBe(false);
});

it("takes a process of another user for running", () => {
  const kill = spyOn(process, "kill").mockImplementation(() => {
    throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
  });
  try {
    expect(isProcessAlive(4711)).toBe(true);
  } finally {
    kill.mockRestore();
  }
});
