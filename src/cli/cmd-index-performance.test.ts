import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";

installCodemapTestTeardown();

const indexTs = join(import.meta.dir, "..", "index.ts");
let root = "";
let reportPath = "";

function git(...args: string[]): void {
  const r = spawnSync(
    "git",
    ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args],
    { cwd: root, encoding: "utf-8" },
  );
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
}

function indexWithReport(...args: string[]): { out: string; report: unknown } {
  const r = spawnSync(
    process.execPath,
    [indexTs, "--root", root, "--performance", ...args],
    {
      encoding: "utf-8",
      env: { ...process.env, CODEMAP_PERFORMANCE_JSON: reportPath },
    },
  );
  if (r.status !== 0) throw new Error(`index failed: ${r.stderr}`);
  return {
    out: r.stdout,
    report: existsSync(reportPath)
      ? JSON.parse(readFileSync(reportPath, "utf-8"))
      : undefined,
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "codemap-idle-perf-"));
  reportPath = join(root, "perf.json");
  writeFileSync(join(root, ".gitignore"), "perf.json\n.codemap\n");
  writeFileSync(join(root, "a.ts"), "export const a = 1;\n");
  git("init", "-q");
  git("add", ".");
  git("commit", "-q", "-m", "first");
  indexWithReport("--full");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const nothingIndexed = {
  collect_ms: 0,
  parse_ms: 0,
  insert_ms: 0,
  index_create_ms: 0,
  bindings_ms: 0,
  module_cycles_ms: 0,
  re_export_chains_ms: 0,
  heritage_ms: 0,
  clones_ms: 0,
  total_ms: 0,
  slowest_files: [],
};

describe("CLI --performance report when nothing changed", () => {
  it("replaces the previous run's report with an idle one", () => {
    const { out, report } = indexWithReport();

    expect(out).toContain("Index is up to date");
    expect(report).toEqual({ ...nothingIndexed, churn_ms: expect.any(Number) });
  }, 60_000);

  it("times the churn refresh an idle run does after a churn setting changes", () => {
    writeFileSync(
      join(root, ".codemap", "config.json"),
      JSON.stringify({ churn: { halfLifeDays: 7 } }),
    );
    rmSync(reportPath);

    const { out, report } = indexWithReport();

    expect(out).toContain("Index is up to date");
    const { churn_ms, ...rest } = report as { churn_ms: number };
    expect(rest).toEqual(nothingIndexed);
    expect(churn_ms).toBeGreaterThan(0);
  }, 60_000);

  it("reports clones_ms above 0 with clones on and 0 with clones off", () => {
    const shared = `export function shared(orders) {
  const rows = orders
    .filter((order) => order.status !== "cancelled")
    .map((order) => ({ id: order.id, total: order.lines.length }))
    .filter((row) => row.total > 0);
  return rows.length;
}`;
    for (let i = 0; i < 120; i++) {
      writeFileSync(
        join(root, `clone-${i}.ts`),
        `${shared}\nexport const n${i} = ${i};\n`,
      );
    }

    const on = indexWithReport("--full", "--with-clones");
    expect((on.report as { clones_ms: number }).clones_ms).toBeGreaterThan(0);

    rmSync(reportPath);
    const off = indexWithReport("--full");
    expect((off.report as { clones_ms: number }).clones_ms).toBe(0);
  }, 60_000);
});
