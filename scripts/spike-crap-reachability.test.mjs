import { describe, expect, it } from "bun:test";
/**
 * Plan 2 slice 2.0 — locks reachability tier counts on fixtures/minimal.
 * Run via `bun run test:scripts`.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { $ } from "bun";

import { isolatedMinimalFixture } from "../src/test-helpers/minimal-fixture.ts";

const REPO_ROOT = join(import.meta.dir, "..");
const fixtureRoot = isolatedMinimalFixture();
const SPIKE_SQL = readFileSync(
  join(REPO_ROOT, "scripts/spike-crap-reachability.sql"),
  "utf-8",
);

describe("spike-crap-reachability (fixtures/minimal)", () => {
  it("assigns 85/40/0% tiers to 8/5/48 function-shaped symbols", async () => {
    await $`bun src/index.ts --full --root ${fixtureRoot}`
      .cwd(REPO_ROOT)
      .quiet();
    const result =
      await $`bun src/index.ts query --json ${SPIKE_SQL} --root ${fixtureRoot}`
        .cwd(REPO_ROOT)
        .quiet();
    expect(result.exitCode).toBe(0);
    const rows = JSON.parse(result.stdout.toString());
    const byTier = Object.fromEntries(
      rows.map((r) => [r.estimated_pct, r.symbol_count]),
    );
    expect(byTier[85]).toBe(8);
    expect(byTier[40]).toBe(5);
    expect(byTier[0]).toBe(48);
  });
});
