import { afterEach, beforeEach } from "bun:test";

import { closeEphemeralDatabase } from "../db";
import { resetResolverForTest } from "../resolver";
import { resetCodemapForTest } from "../runtime";

/**
 * Clears process-global codemap + resolver state. Maintainer tests only —
 * not a consumer surface.
 */
export function resetRuntimeForTest(): void {
  // Closing the in-memory handle also discards its build marker: both live on
  // the same record in `src/db.ts`, so they cannot drift.
  closeEphemeralDatabase();
  resetCodemapForTest();
  resetResolverForTest();
}

/**
 * Register `beforeEach` + `afterEach` reset for suites that call `initCodemap`.
 * `beforeEach` clears bleed from prior files (e.g. `createCodemap` without teardown).
 */
export function installCodemapTestTeardown(): void {
  beforeEach(() => {
    resetRuntimeForTest();
  });
  afterEach(() => {
    resetRuntimeForTest();
  });
}
