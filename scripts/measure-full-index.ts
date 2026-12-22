#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { cpus, loadavg, release, tmpdir, totalmem, type } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import { parseArgs } from "node:util";

import { processTreeBytes } from "../src/memory-sampler";

const REPOSITORIES: Record<string, { url: string; commit: string }> = {
  codemap: {
    url: "https://github.com/stainless-code/codemap.git",
    commit: "8f70d7662a04d3ba25b0c994248c6039f32bff6e",
  },
  "typescript-eslint": {
    url: "https://github.com/typescript-eslint/typescript-eslint.git",
    commit: "6a7b0eaaadc98efa44f277f72b64b8263ec93d63",
  },
  "cal.com": {
    url: "https://github.com/calcom/cal.com.git",
    commit: "ae027bb70e694e2d2c44569f398d6cbcee0389b1",
  },
  webpack: {
    url: "https://github.com/webpack/webpack.git",
    commit: "f37004962ac8223c37f270bbdc9b7dce88e6c838",
  },
  n8n: {
    url: "https://github.com/n8n-io/n8n.git",
    commit: "0240373f1e037c6edeb7bd6624785146b40a3cd2",
  },
  vscode: {
    url: "https://github.com/microsoft/vscode.git",
    commit: "374cee6a2d7870b495e6aec338dbd8bbe7f7e85b",
  },
};

const USAGE = `usage: bun run measure [<repository>...] [options]

Repositories: ${Object.keys(REPOSITORIES).join(", ")}, or a folder.
Without one, all of the set.

  --build <file|version>  a built dist/index.mjs, or a version from npm; give it
                          twice to compare two builds (default: dist/index.mjs)
  --runs <n>              runs of each build on each repository (default: 3)
  --max-load <n>          before each run, wait until the load average is below n
  --out <file>            where to save all runs as JSON`;

const SAMPLE_EVERY_MS = 100;
const WORK_DIR = join(realpathSync(tmpdir()), "codemap-measure");
const REPO_ROOT = resolve(import.meta.dirname, "..");

interface Build {
  name: string;
  entry: string;
}

interface Repository {
  name: string;
  folder: string;
  commit: string;
}

interface PhaseCost {
  ms: number;
  peak_memory_bytes?: number;
}

interface Run {
  repository: string;
  commit: string;
  build: string;
  load_average: number;
  files?: number;
  total_ms: number;
  peak_memory_bytes?: number;
  index_bytes: number;
  phases: Record<string, PhaseCost>;
  failure?: { reason: string; phase: string; stderr: string };
}

function usageError(message: string): never {
  console.error(`${message}\n\n${USAGE}`);
  process.exit(2);
}

function capture(purpose: string, command: string[], cwd: string): string {
  const result = spawnSync(command[0]!, command.slice(1), {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_LFS_SKIP_SMUDGE: "1" },
  });
  if (result.status !== 0) {
    console.error(
      `Could not ${purpose}: ${command.join(" ")} failed.\n${result.stderr || result.error?.message}`,
    );
    process.exit(1);
  }
  return result.stdout.trim();
}

function isPinned(name: string): boolean {
  return Object.hasOwn(REPOSITORIES, name);
}

function repositoryFolder(name: string): string {
  return isPinned(name) ? join(WORK_DIR, "repositories", name) : resolve(name);
}

function prepareRepository(name: string): Repository {
  const folder = repositoryFolder(name);
  if (!isPinned(name)) {
    const head = spawnSync("git", ["rev-parse", "HEAD"], {
      cwd: folder,
      encoding: "utf8",
    });
    return {
      name: basename(folder),
      folder,
      commit: head.status === 0 ? head.stdout.trim() : "none",
    };
  }
  const pinned = REPOSITORIES[name]!;
  mkdirSync(folder, { recursive: true });
  const git = (...args: string[]) =>
    capture(`prepare ${name}`, ["git", ...args], folder);
  git("init", "--quiet");
  const head = spawnSync("git", ["rev-parse", "HEAD"], {
    cwd: folder,
    encoding: "utf8",
  });
  if (head.stdout.trim() !== pinned.commit) {
    console.error(`Fetching ${name}…`);
    git("fetch", "--quiet", "--depth", "1", pinned.url, pinned.commit);
    git("checkout", "--quiet", "--force", "--detach", pinned.commit);
  }
  return { name, folder, commit: pinned.commit };
}

function prepareBuild(spec: string): Build {
  if (existsSync(spec)) return { name: spec, entry: resolve(spec) };
  if (!/^\d+\.\d+\.\d+/.test(spec)) {
    usageError(`No file ${spec}. Run \`bun run build\` first?`);
  }
  const folder = join(WORK_DIR, "builds", spec);
  const entry = join(
    folder,
    "node_modules/@stainless-code/codemap/dist/index.mjs",
  );
  if (!existsSync(entry)) {
    console.error(`Installing codemap ${spec}…`);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "package.json"), '{ "private": true }\n');
    const firewall = Bun.which("sfw");
    capture(
      `install codemap ${spec}`,
      [
        ...(firewall ? [firewall] : []),
        "npm",
        "install",
        "--no-audit",
        "--no-fund",
        `@stainless-code/codemap@${spec}`,
      ],
      folder,
    );
  }
  return { name: spec, entry };
}

function failureReason(stderr: string, exit: string): string {
  if (/out of memory|cannot allocate memory/i.test(stderr)) {
    return "out of memory";
  }
  if (exit === "SIGKILL") return "killed (SIGKILL), perhaps out of memory";
  return `failed (${exit})`;
}

function readReport(path: string): Record<string, unknown> {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** Phases of one run. "other" is the rest of the process time, start and exit included. */
function phaseCosts(
  report: Record<string, unknown>,
  totalMs: number,
): Record<string, PhaseCost> {
  const peaks = report.peak_memory_bytes as Record<string, number> | undefined;
  const phases: Record<string, PhaseCost> = {};
  let rest = totalMs;
  for (const [key, value] of Object.entries(report)) {
    const phase = /^(.+)_ms$/.exec(key)?.[1];
    if (phase === undefined || ["total", "run", "other"].includes(phase)) {
      continue;
    }
    phases[phase] = {
      ms: Number(value),
      peak_memory_bytes: peaks?.[phase] || undefined,
    };
    rest -= Number(value);
  }
  phases.other = { ms: rest, peak_memory_bytes: peaks?.other || undefined };
  return phases;
}

function highest(values: (number | undefined)[]): number | undefined {
  const known = values.filter((value) => value !== undefined);
  return known.length === 0 ? undefined : Math.max(...known);
}

let stopRun = (): void => {};
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    stopRun();
    process.exit(1);
  });
}

async function measureOnce(build: Build, repository: Repository): Promise<Run> {
  mkdirSync(WORK_DIR, { recursive: true });
  const scratch = mkdtempSync(join(WORK_DIR, "run-"));
  const stateDir = join(scratch, "state");
  const reportPath = join(scratch, "report.json");
  const load = loadavg()[0]!;
  const start = performance.now();
  const child = Bun.spawn(
    [
      "node",
      build.entry,
      "--root",
      repository.folder,
      "--state-dir",
      stateDir,
      "--full",
      "--performance",
    ],
    {
      cwd: repository.folder,
      env: { ...process.env, CODEMAP_PERFORMANCE_JSON: reportPath },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  let peak: number | undefined;
  const sampler = setInterval(() => {
    peak = highest([peak, processTreeBytes(child.pid)]);
  }, SAMPLE_EVERY_MS);
  const cleanUp = (): void => {
    clearInterval(sampler);
    child.kill("SIGKILL");
    rmSync(scratch, { recursive: true, force: true });
  };
  stopRun = cleanUp;
  try {
    const [stdout, stderr] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    const totalMs = Math.round(performance.now() - start);
    const report = readReport(reportPath);
    const phases = phaseCosts(report, totalMs);
    const files = /^\s*files:\s+(\d+)/m.exec(stdout)?.[1];
    const run: Run = {
      repository: repository.name,
      commit: repository.commit,
      build: build.name,
      load_average: Number(load.toFixed(2)),
      files: files === undefined ? undefined : Number(files),
      total_ms: totalMs,
      peak_memory_bytes: highest([
        peak,
        ...Object.values(phases).map((phase) => phase.peak_memory_bytes),
      ]),
      index_bytes: ["index.db", "index.db-wal"]
        .map((file) =>
          statSync(join(stateDir, file), { throwIfNoEntry: false }),
        )
        .reduce((sum, stat) => sum + (stat?.size ?? 0), 0),
      phases,
    };
    const exit = String(child.signalCode ?? `exit code ${child.exitCode}`);
    if (child.exitCode !== 0) {
      run.failure = {
        reason: failureReason(stderr, exit),
        phase: String(report.unfinished_phase ?? "unknown"),
        stderr: stderr.slice(-2000),
      };
    }
    return run;
  } finally {
    cleanUp();
    stopRun = () => {};
  }
}

async function waitForQuietMachine(maxLoad: number): Promise<void> {
  if (loadavg()[0]! < maxLoad) return;
  console.error(
    `Waiting: load average ${loadavg()[0]!.toFixed(1)}, limit ${maxLoad}…`,
  );
  while (loadavg()[0]! >= maxLoad) await Bun.sleep(5000);
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[middle]!
    : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

function spread(
  values: (number | undefined)[],
  unit: string,
  divisor: number,
): string {
  const known = values.filter((value) => value !== undefined);
  if (known.length === 0) return "–";
  const format = (value: number) => (value / divisor).toFixed(2);
  const middle = `${format(median(known))} ${unit}`;
  return known.length === 1
    ? middle
    : `${middle} (${format(Math.min(...known))}–${format(Math.max(...known))})`;
}

const seconds = (values: (number | undefined)[]) => spread(values, "s", 1000);
const gigabytes = (values: (number | undefined)[]) =>
  spread(values, "GB", 1024 ** 3);

function change(sides: (number | undefined)[][]): string {
  const [before, after] = sides.map((values) => {
    const known = values.filter((value) => value !== undefined);
    return known.length === 0 ? undefined : median(known);
  });
  if (before === undefined || after === undefined) return "–";
  if (before === 0 && after > 0) return "from 0";
  if (before === 0) return "+0.0%";
  const percent = (after / before - 1) * 100;
  return `${percent < 0 ? "−" : "+"}${Math.abs(percent).toFixed(1)}%`;
}

/** One Markdown table: phases as rows, the median (lowest–highest) of each build as columns. */
function printTable(runs: Run[], builds: Build[]): void {
  const sides = builds.map(({ name }) =>
    runs.filter((run) => run.build === name && run.failure === undefined),
  );
  const { repository, commit } = runs[0]!;
  const files = runs.find((run) => run.files !== undefined)?.files;
  console.log(
    `\n${repository} (${commit.slice(0, 8)}, ${files ?? "unknown"} files)`,
  );
  for (const { build, failure } of runs) {
    if (failure === undefined) continue;
    const { reason, phase } = failure;
    console.log(`${build}: ${reason}, phase: ${phase}`);
  }
  if (sides.every((side) => side.length === 0)) return;

  const compare = builds.length === 2;
  if (compare) {
    console.log(`Before: ${builds[0]!.name}\nAfter: ${builds[1]!.name}`);
  }
  const row = (cells: string[]) => console.log(`| ${cells.join(" | ")} |`);
  const header = [
    "Phase",
    ...(compare
      ? [
          "Time before",
          "Peak memory before",
          "Time after",
          "Peak memory after",
          "Time change",
          "Memory change",
        ]
      : ["Time", "Peak memory"]),
  ];
  row(header);
  row(header.map((_, index) => (index === 0 ? "---" : "---:")));
  const costRow = (name: string, cost: (run: Run) => PhaseCost | undefined) => {
    const ms = sides.map((side) => side.map((run) => cost(run)?.ms));
    const peaks = sides.map((side) =>
      side.map((run) => cost(run)?.peak_memory_bytes),
    );
    row([
      name,
      ...sides.flatMap((_, i) => [seconds(ms[i]!), gigabytes(peaks[i]!)]),
      ...(compare ? [change(ms), change(peaks)] : []),
    ]);
  };
  const phases = new Set(
    sides.flat().flatMap((run) => Object.keys(run.phases)),
  );
  phases.delete("other");
  for (const phase of [...phases, "other"]) {
    const ran = sides.flat().some((run) => (run.phases[phase]?.ms ?? 0) > 0);
    if (ran) costRow(phase, (run) => run.phases[phase]);
  }
  costRow("**Total**", (run) => ({
    ms: run.total_ms,
    peak_memory_bytes: run.peak_memory_bytes,
  }));
  const sizes = sides.map((side) => side.map((run) => run.index_bytes));
  row([
    "Index size",
    ...sizes.flatMap((bytes) => ["", gigabytes(bytes)]),
    ...(compare ? ["", change(sizes)] : []),
  ]);
}

/** Resolves links also in a path whose last parts don't exist yet. */
function realPath(path: string): string {
  return existsSync(path)
    ? realpathSync(path)
    : join(realPath(dirname(path)), basename(path));
}

function isInside(folder: string, path: string): boolean {
  const way = relative(folder, path);
  return way !== ".." && !way.startsWith(`..${sep}`) && !isAbsolute(way);
}

function positive(name: string, value: string): number {
  const number = Number(value);
  if (!(number > 0)) usageError(`--${name} must be a number above 0.`);
  return number;
}

function readArguments() {
  try {
    return parseArgs({
      allowPositionals: true,
      options: {
        build: { type: "string", multiple: true },
        runs: { type: "string", default: "3" },
        "max-load": { type: "string" },
        out: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (error) {
    return usageError(error instanceof Error ? error.message : String(error));
  }
}

async function main(): Promise<void> {
  const { values, positionals } = readArguments();
  if (values.help) return console.log(USAGE);
  const runs = positive("runs", values.runs);
  if (!Number.isInteger(runs)) usageError("--runs must be a whole number.");
  const maxLoad =
    values["max-load"] === undefined
      ? Infinity
      : positive("max-load", values["max-load"]);
  const specs = values.build ?? [
    relative(process.cwd(), join(REPO_ROOT, "dist/index.mjs")),
  ];
  if (specs.length > 2 || new Set(specs).size !== specs.length) {
    usageError("Give one --build, or two different ones.");
  }
  const names =
    positionals.length > 0 ? positionals : Object.keys(REPOSITORIES);
  const unknown = names.find((name) => !isPinned(name) && !existsSync(name));
  if (unknown !== undefined) usageError(`Unknown repository ${unknown}.`);

  const startedAt = new Date().toISOString();
  const out = resolve(
    values.out ??
      join(WORK_DIR, `result-${startedAt.replaceAll(/[:.]/g, "-")}.json`),
  );
  const measured = names.find((name) =>
    isInside(realPath(repositoryFolder(name)), realPath(out)),
  );
  if (measured !== undefined) {
    usageError(
      `The result file ${out} is inside ${measured} and would be indexed. Choose another --out.`,
    );
  }
  mkdirSync(dirname(out), { recursive: true });
  const builds = specs.map(prepareBuild);
  const repositories = names.map(prepareRepository);
  const result = {
    started_at: startedAt,
    machine: {
      cpu: cpus()[0]?.model,
      cores: cpus().length,
      memory_bytes: totalmem(),
      system: `${type()} ${release()}`,
      node: capture("run Node", ["node", "--version"], REPO_ROOT),
    },
    runs: [] as Run[],
  };
  for (const repository of repositories) {
    const repositoryRuns: Run[] = [];
    for (let i = 0; i < runs; i++) {
      for (const build of i % 2 === 0 ? builds : builds.toReversed()) {
        await waitForQuietMachine(maxLoad);
        const run = await measureOnce(build, repository);
        repositoryRuns.push(run);
        result.runs.push(run);
        writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`);
        console.error(
          `${repository.name} ${i + 1}/${runs} ${build.name}: ${run.failure?.reason ?? "ok"}, ${seconds([run.total_ms])}, ${gigabytes([run.peak_memory_bytes])}, load ${run.load_average}`,
        );
      }
    }
    printTable(repositoryRuns, builds);
  }
  console.error(
    `\nAll runs: ${out}\nClones and installed builds stay in ${WORK_DIR}; delete it when you are done.`,
  );
  if (result.runs.some((run) => run.failure !== undefined)) process.exit(1);
}

await main();
