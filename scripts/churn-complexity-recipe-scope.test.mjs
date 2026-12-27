import { describe, expect, it } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { $ } from "bun";

import { isolatedMinimalFixture } from "../src/test-helpers/minimal-fixture.ts";

const REPO_ROOT = join(import.meta.dir, "..");
const fixtureRoot = isolatedMinimalFixture();

async function indexAndSeedChurn() {
  const configPath = join(fixtureRoot, ".codemap", "config.json");
  const config = JSON.parse(readFileSync(configPath, "utf-8"));
  config.churn = { file: "file-churn-seed.json" };
  writeFileSync(configPath, JSON.stringify(config));
  await $`bun src/index.ts --full --root ${fixtureRoot}`.cwd(REPO_ROOT).quiet();
}

describe("churn-complexity path_prefix", () => {
  it("path_prefix excludes files outside the subtree", async () => {
    await indexAndSeedChurn();
    const result =
      await $`bun src/index.ts query --recipe churn-complexity --json --params path_prefix=src/lib/ --root ${fixtureRoot}`
        .cwd(REPO_ROOT)
        .quiet();
    expect(result.exitCode).toBe(0);
    const rows = JSON.parse(result.stdout.toString());
    expect(rows.every((r) => r.file_path.startsWith("src/lib/"))).toBe(true);
    expect(rows.some((r) => r.file_path === "src/api/client.ts")).toBe(false);
    expect(rows.map((r) => r.file_path)).toEqual([
      "src/lib/complexity-fixture.ts",
      "src/lib/cache.ts",
    ]);
  });
});
