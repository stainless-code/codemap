import { afterEach, beforeEach, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(import.meta.dirname, "measure-full-index.ts");
const MB = 1024 * 1024;

let folder = "";

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "codemap-measure-test-"));
  mkdirSync(join(folder, "project"));
});

afterEach(() => {
  rmSync(folder, { recursive: true, force: true });
});

/** A stand-in for a built codemap: logs its name, writes an index, then runs `body`. */
function fakeBuild(name, body) {
  const file = join(folder, `${name}.mjs`);
  writeFileSync(
    file,
    `import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
appendFileSync(${JSON.stringify(join(folder, "order.log"))}, "${name}\\n");
const state = process.argv[process.argv.indexOf("--state-dir") + 1];
mkdirSync(state, { recursive: true });
writeFileSync(state + "/index.db", Buffer.alloc(3 * ${MB}));
const report = (content) =>
  writeFileSync(process.env.CODEMAP_PERFORMANCE_JSON, JSON.stringify(content));
${body}
console.log("  files:        42");
`,
  );
  return file;
}

function measure(...args) {
  const out = join(folder, "result.json");
  const result = spawnSync(
    "bun",
    [SCRIPT, join(folder, "project"), "--out", out, ...args],
    { encoding: "utf8" },
  );
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    runs: () => JSON.parse(readFileSync(out, "utf8")).runs,
  };
}

const finished = (parseMs) => `report({
  parse_ms: ${parseMs}, total_ms: ${parseMs}, other_ms: 1, run_ms: ${parseMs + 1},
  peak_memory_bytes: { parse: ${64 * MB}, other: ${32 * MB} },
});`;

it("compares two builds in alternating order and saves every run", () => {
  const before = fakeBuild("before", finished(2));
  const after = fakeBuild("after", finished(3));

  const result = measure("--build", before, "--build", after, "--runs", "3");

  expect(result.status).toBe(0);
  expect(
    readFileSync(join(folder, "order.log"), "utf8").trim().split("\n"),
  ).toEqual(["before", "after", "after", "before", "before", "after"]);
  const runs = result.runs();
  expect(runs).toHaveLength(6);
  for (const run of runs) {
    expect(run).toMatchObject({
      repository: "project",
      files: 42,
      index_bytes: 3 * MB,
    });
    const parts = Object.values(run.phases).map((phase) => phase.ms);
    expect(parts.reduce((sum, ms) => sum + ms, 0)).toBe(run.total_ms);
  }
  const parseRow = result.stdout
    .split("\n")
    .find((line) => line.startsWith("| parse"));
  expect(parseRow).toContain("+50.0%");
}, 60_000);

it.skipIf(process.platform === "win32")(
  "counts the memory of child processes for a build without a memory report",
  () => {
    const build = fakeBuild(
      "old",
      `report({ parse_ms: 5, total_ms: 9 });
spawnSync(process.execPath, ["-e", "const b = Buffer.alloc(200 * ${MB}, 1); setTimeout(() => b[0], 800)"]);`,
    );

    const result = measure("--build", build, "--runs", "1");

    expect(result.status).toBe(0);
    const [run] = result.runs();
    expect(run.peak_memory_bytes).toBeGreaterThan(220 * MB);
    expect(run.phases.parse).toEqual({ ms: 5 });
    expect(run.phases.other.ms).toBe(run.total_ms - 5);
  },
  60_000,
);

it("names the phase in which a run ran out of memory", () => {
  const build = fakeBuild(
    "greedy",
    `report({ unfinished_phase: "insert" });
const { Worker } = await import("node:worker_threads");
const worker = new Worker("const rows = []; for (;;) rows.push([rows.length]);", {
  eval: true,
  resourceLimits: { maxOldGenerationSizeMb: 16 },
});
await new Promise((_, reject) => worker.on("error", reject));`,
  );

  const result = measure("--build", build, "--runs", "1");

  expect(result.status).toBe(1);
  expect(result.stdout).toContain("out of memory, phase: insert");
  expect(result.runs()[0].failure).toMatchObject({
    reason: "out of memory",
    phase: "insert",
  });
}, 60_000);

it("refuses an unknown repository before it measures anything", () => {
  const result = spawnSync("bun", [SCRIPT, "no-such-repository"], {
    encoding: "utf8",
  });

  expect(result.status).toBe(2);
  expect(result.stderr).toContain("Unknown repository no-such-repository.");
});
