import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const entry = join(import.meta.dir, "../index.ts");
let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "codemap-recipes-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function runCli(...args: string[]) {
  const { stdout, stderr, exitCode } = Bun.spawnSync([
    process.execPath,
    entry,
    "--root",
    root,
    "--state-dir",
    "state",
    ...args,
  ]);
  return { out: stdout.toString(), err: stderr.toString(), exitCode };
}

describe("codemap recipes", () => {
  it("groups bundled and project recipes before indexing", () => {
    const dir = join(root, "state", "recipes");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "team-audit.sql"), "SELECT 1");
    writeFileSync(join(dir, "team-audit.md"), "Audit team naming rules.");
    const result = runCli("recipes");
    expect(result.exitCode).toBe(0);
    expect(result.out).toContain("Graphs & types\n");
    expect(result.out).toMatch(/fan-in +Files ranked by dependent count/);
    expect(result.out).toMatch(
      /Project recipes\n +team-audit +Audit team naming rules\./,
    );
    expect(runCli("recipes", "NAMING").out).toContain("team-audit");
  });

  it("searches ids without case sensitivity and shows parameters and an example", () => {
    const result = runCli("recipes", "FIND-CALL-SITES");
    expect(result.exitCode).toBe(0);
    expect(result.out).toContain("callee (string, required)");
    expect(result.out).toContain(
      "codemap query --recipe find-call-sites --params callee=",
    );
    expect(result.out).not.toContain("fan-in");
  });

  it("returns an array in the same shape and order as the existing JSON catalog", () => {
    const result = runCli("recipes", "--json");
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.out)).toEqual(
      JSON.parse(runCli("query", "--recipes-json").out),
    );
    expect(
      JSON.parse(runCli("recipes", "FIND-CALL-SITES", "--json").out),
    ).toEqual([
      expect.objectContaining({
        id: "find-call-sites",
        category: expect.any(String),
        params: [expect.objectContaining({ name: "callee" })],
        example: expect.stringContaining("--params callee="),
      }),
    ]);
    expect(runCli("recipes", "no-such-recipe-xyz", "--json").out.trim()).toBe(
      "[]",
    );
    expect(runCli("recipes", "no-such-recipe-xyz").out).toContain(
      "No recipes match",
    );
  });

  it("points help and unknown-recipe errors to search", () => {
    expect(runCli("--help").out).toContain("codemap recipes");
    expect(runCli("query", "--help").out).toContain("codemap recipes <term>");
    for (const args of [["query", "--recipe"], ["apply"]]) {
      const result = runCli(...args, "fan-ot");
      expect(result.exitCode).toBe(1);
      expect(result.err).toContain("Did you mean `fan-out`");
      expect(result.err).toContain("codemap recipes <term>");
      expect(result.err).not.toContain("worst-covered-exports");
    }
  });
});
