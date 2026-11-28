import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { arch, cpus, release, tmpdir } from "node:os";
import { join, resolve } from "node:path";

const [before, after] = process.argv.slice(2);
if (!before || !after) {
  throw new Error(
    "Usage: bun scripts/benchmark-incremental.ts <before/index.mjs> <after/index.mjs>",
  );
}

const runs = 5;
const fileCount = 2_000;
const scratch = mkdtempSync(join(tmpdir(), "codemap-benchmark-incremental-"));
const reportPath = join(scratch, "performance.json");
interface Sample {
  bindingsMs: number;
  indexMs: number;
  cliMs: number;
}
const samples: Record<"before" | "after", Sample[]> = { before: [], after: [] };
const baseline = resolve(before);
const candidate = resolve(after);
const node = execFileSync("node", ["--version"], { encoding: "utf8" }).trim();

function measure(root: string, entry: string): Sample {
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", root, ...args], { encoding: "utf8" });
  const run = (...args: string[]) =>
    execFileSync("node", [entry, "--root", root, ...args], {
      encoding: "utf8",
      env: { ...process.env, CODEMAP_PERFORMANCE_JSON: reportPath },
    });

  git("init", "-q");
  writeFileSync(join(root, ".gitignore"), ".codemap/\n");
  for (let i = 0; i < fileCount / 4; i++) {
    writeFileSync(
      join(root, `leaf-${i}.ts`),
      `export function value() { return ${i}; }\n`,
    );
    writeFileSync(
      join(root, `inner-${i}.ts`),
      `export { value } from "./leaf-${i}";\n`,
    );
    writeFileSync(
      join(root, `outer-${i}.ts`),
      `export * from "./inner-${i}";\n`,
    );
    writeFileSync(
      join(root, `consumer-${i}.ts`),
      `import { value } from "./outer-${i}";\nexport const result = value();\n`,
    );
  }
  git("add", ".");
  git(
    "-c",
    "user.name=Codemap Benchmark",
    "-c",
    "user.email=benchmark@example.test",
    "commit",
    "-qm",
    "Generate benchmark fixture",
  );

  const full = run("--full");
  assert.match(full, /2000 files indexed, 0 unchanged, \d+ms/);
  writeFileSync(
    join(root, "leaf-0.ts"),
    "\nexport function value() { return 1000; }\n",
  );

  rmSync(reportPath, { force: true });
  const start = performance.now();
  const incremental = run("--performance");
  const cliMs = Math.round(performance.now() - start);
  assert.match(incremental, /1 files indexed, 0 unchanged, \d+ms/);
  const { bindings_ms: bindingsMs, total_ms: indexMs } = JSON.parse(
    readFileSync(reportPath, "utf8"),
  );
  assert(
    Number.isFinite(bindingsMs) && Number.isFinite(indexMs),
    "Missing incremental phase timings",
  );

  const bindings = run(
    "query",
    "--json",
    `SELECT s.file_path, s.line_start FROM bindings b
     JOIN "references" r ON r.id = b.reference_id
     JOIN symbols s ON s.id = b.resolved_symbol_id
     WHERE r.file_path = 'consumer-0.ts' AND r.name = 'value' AND r.line_start = 2`,
  );
  assert.deepEqual(JSON.parse(bindings), [
    { file_path: "leaf-0.ts", line_start: 2 },
  ]);
  return { bindingsMs, indexMs, cliMs };
}

try {
  for (let i = 0; i < runs; i++) {
    for (const [label, entry] of [
      ["before", baseline],
      ["after", candidate],
    ] as const) {
      const root = mkdtempSync(join(scratch, `${label}-`));
      samples[label].push(measure(root, entry));
    }
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

console.log({
  node,
  bun: Bun.version,
  cpu: cpus()[0]?.model,
  arch: arch(),
  kernel: release(),
});
for (const [label, group] of Object.entries(samples)) {
  console.log(label);
  console.table(group);
  for (const metric of ["bindingsMs", "indexMs", "cliMs"] as const) {
    const sorted = group.map((sample) => sample[metric]).sort((a, b) => a - b);
    console.log(
      `  ${metric}: median ${sorted[Math.floor(runs / 2)]} ms, range ${sorted[0]}–${sorted.at(-1)} ms`,
    );
  }
}
