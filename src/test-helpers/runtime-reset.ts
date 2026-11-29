import { afterEach, beforeEach } from "bun:test";

import { resetEphemeralIndexState } from "../application/ephemeral";
import { closeEphemeralDatabase } from "../db";
import { resetResolverForTest } from "../resolver";
import { resetCodemapForTest } from "../runtime";

/**
 * Clears process-global codemap + resolver state. Maintainer tests only —
 * not a consumer surface.
 */
export function resetRuntimeForTest(): void {
  resetEphemeralIndexState();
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
