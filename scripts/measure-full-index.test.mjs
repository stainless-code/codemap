import { afterEach, beforeEach, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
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
  return measureWith({}, ...args);
}

function measureWith(env, ...args) {
  const out = join(folder, "result.json");
  const result = spawnSync(
    "bun",
    [SCRIPT, join(folder, "project"), "--out", out, ...args],
    {
      encoding: "utf8",
      env: { ...process.env, TMPDIR: folder, TEMP: folder, ...env },
    },
  );
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    runs: () => JSON.parse(readFileSync(out, "utf8")).runs,
  };
}

function pathWithFake(tool, script) {
  const tools = join(folder, "tools");
  mkdirSync(tools);
  writeFileSync(join(tools, tool), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  return `${tools}:${process.env.PATH}`;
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

it.skipIf(process.platform === "win32")(
  "shows memory that it can't measure as unknown",
  () => {
    const build = fakeBuild("old", "report({ parse_ms: 5, total_ms: 9 });");

    const result = measureWith(
      { PATH: pathWithFake("ps", "exit 1") },
      "--build",
      build,
      "--runs",
      "1",
    );

    expect(result.status).toBe(0);
    expect(result.runs()[0]).not.toHaveProperty("peak_memory_bytes");
    expect(result.stdout).toMatch(/\*\*Total\*\* \| [\d.]+ s \| – \|/);
  },
  60_000,
);

it("refuses a result file inside the measured folder", () => {
  const build = fakeBuild("before", finished(2));
  const out = join(folder, "project", "results", "result.json");

  const result = measure("--build", build, "--out", out);

  expect(result.status).toBe(2);
  expect(result.stderr).toContain("would be indexed");
  expect(existsSync(join(folder, "order.log"))).toBe(false);
  expect(existsSync(join(folder, "project", "results"))).toBe(false);
});

it("shows a phase that took no time before as a change from 0", () => {
  const before = fakeBuild("before", finished(0));
  const after = fakeBuild("after", finished(3));

  const result = measure("--build", before, "--build", after, "--runs", "1");

  expect(result.stdout).toMatch(/^\| parse .*\| from 0 \|/m);
}, 60_000);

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

it.each(["no-such-repository", "constructor"])(
  "refuses the unknown repository %s before it measures anything",
  (name) => {
    const result = spawnSync("bun", [SCRIPT, name], { encoding: "utf8" });

    expect(result.status).toBe(2);
    expect(result.stderr).toContain(`Unknown repository ${name}.`);
  },
);

it.skipIf(process.platform === "win32")(
  "says which repository Git could not prepare",
  () => {
    const build = fakeBuild("before", finished(2));
    const env = {
      ...process.env,
      PATH: pathWithFake("git", "echo 'fatal: no network' >&2; exit 128"),
      TMPDIR: folder,
    };

    const result = spawnSync("bun", [SCRIPT, "webpack", "--build", build], {
      encoding: "utf8",
      env,
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toBe(
      "Could not prepare webpack: git init --quiet failed.\nfatal: no network\n\n",
    );
  },
);
