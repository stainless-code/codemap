import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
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

function writeModules(count: number): void {
  for (let i = 0; i < count; i++) {
    writeFileSync(
      join(root, `module-${i}.ts`),
      `import { a } from "./a";\nexport const m${i} = () => a + ${i};\n`,
    );
  }
}

describe("CLI --performance report of a full rebuild", () => {
  it("assigns the whole run to phases, each with its peak memory", () => {
    writeModules(300);
    writeFileSync(join(root, "a.css"), ".a { color: red; }\n");

    const { out, report } = indexWithReport("--full");

    const {
      run_ms,
      total_ms,
      peak_memory_bytes: peaks,
      ...rest
    } = report as Record<string, number> & {
      peak_memory_bytes: Record<string, number>;
    };
    const phases = Object.entries(rest).filter(([key]) => key.endsWith("_ms"));
    expect(phases.reduce((sum, [, ms]) => sum + ms, 0)).toBe(run_ms);
    expect(run_ms).toBeGreaterThanOrEqual(
      rest.collect_ms! + total_ms + rest.churn_ms! - 3,
    );
    expect(phases.map(([key]) => key.slice(0, -"_ms".length)).sort()).toEqual(
      Object.keys(peaks).sort(),
    );
    for (const phase of ["collect", "parse", "insert", "churn", "other"]) {
      expect(peaks[phase]).toBeGreaterThan(20 * 1024 * 1024);
    }
    expect(peaks.clones).toBe(0);
    expect(out).toMatch(/insert:\s+\d+\s+\d+ MB/);
  }, 60_000);

  it.skipIf(process.platform === "win32")(
    "leaves the unfinished phase in the report when the run is killed",
    async () => {
      const tools = join(root, "tools");
      mkdirSync(tools);
      writeFileSync(
        join(tools, "git"),
        `#!/bin/sh
case "$*" in
  ls-files*) while kill -0 "$PPID" 2>/dev/null; do sleep 0.1; done; exit 1 ;;
esac
exec "${Bun.which("git")}" "$@"
`,
        { mode: 0o755 },
      );
      rmSync(reportPath);
      const run = spawn(
        process.execPath,
        [indexTs, "--root", root, "--performance", "--full"],
        {
          stdio: "ignore",
          env: {
            ...process.env,
            PATH: `${tools}:${process.env.PATH}`,
            CODEMAP_PERFORMANCE_JSON: reportPath,
          },
        },
      );
      const exited = once(run, "exit");
      const report = () =>
        existsSync(reportPath) ? readFileSync(reportPath, "utf-8") : "";
      const deadline = Date.now() + 20_000;
      while (!report().includes("collect") && Date.now() < deadline) {
        await Bun.sleep(5);
      }
      run.kill("SIGKILL");
      await exited;

      expect(JSON.parse(report())).toEqual({ unfinished_phase: "collect" });
    },
    60_000,
  );

  it("counts the inserts of an incremental run as insert", () => {
    writeModules(300);
    const incremental = indexWithReport().report as { insert_ms: number };
    expect(incremental.insert_ms).toBeGreaterThan(0);
  }, 60_000);
});

describe("CLI --performance report when nothing changed", () => {
  it("replaces the previous run's report with an idle one", () => {
    const { out, report } = indexWithReport();

    expect(out).toContain("Index is up to date");
    expect(report).toMatchObject({
      ...nothingIndexed,
      churn_ms: expect.any(Number),
    });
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
    expect(rest).toMatchObject(nothingIndexed);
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

    writeFileSync(
      join(root, ".codemap", "config.json"),
      JSON.stringify({ clones: { enabled: false } }),
    );
    rmSync(reportPath);
    const off = indexWithReport("--full");
    expect((off.report as { clones_ms: number }).clones_ms).toBe(0);
  }, 60_000);
});
