import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const entry = join(import.meta.dir, "..", "index.ts");

describe("query default vs --json (integration)", () => {
  let root: string;

  function runCli(...args: string[]) {
    return Bun.spawnSync([process.execPath, entry, "--root", root, ...args]);
  }

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "codemap-query-output-"));
    const symbols = Array.from(
      { length: 50 },
      (_, i) => `export const symbol${i} = ${i};`,
    );
    writeFileSync(join(root, "symbols.ts"), symbols.join("\n"));
    const result = runCli("--full");
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function query(...args: string[]) {
    return runCli("query", "--no-auto-index", ...args);
  }

  test("--json parses to a JSON array with expected row count", () => {
    const sql =
      "SELECT name FROM symbols ORDER BY file_path, line_start LIMIT 7";
    const result = query("--json", sql);
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(result.stderr.toString()).toBe("");
    const rows = JSON.parse(result.stdout.toString()) as unknown[];
    expect(Array.isArray(rows)).toBe(true);
    expect(rows.length).toBe(7);
  });

  test("--json stdout is smaller than console.table for multi-row results", () => {
    const sql =
      "SELECT name, kind FROM symbols ORDER BY file_path, line_start LIMIT 50";
    const table = query(sql);
    const json = query("--json", sql);
    expect(table.exitCode).toBe(0);
    expect(json.exitCode).toBe(0);
    expect(json.stdout.length).toBeLessThan(table.stdout.length);
  });
});
