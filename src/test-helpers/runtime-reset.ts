import { afterEach, beforeEach } from "bun:test";

import { closeEphemeralDatabase } from "../db";
import { resetResolverForTest } from "../resolver";
import { resetCodemapForTest } from "../runtime";

export function resetRuntimeForTest(): void {
  closeEphemeralDatabase();
  resetCodemapForTest();
  resetResolverForTest();
}

export function installCodemapTestTeardown(): void {
  beforeEach(() => {
    resetRuntimeForTest();
  });
  afterEach(() => {
    resetRuntimeForTest();
  });
}
