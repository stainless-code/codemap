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

import { everydayJobs } from "./measure-everyday";
import type { KnownAnswers } from "./measure-everyday";
import {
  acceptedSince,
  compareJobs,
  describeWorse,
  isWorse,
  isWorthRepeating,
  LIMITS_FILE,
  parseLimits,
} from "./measure-limits";
import type { Compared, LimitedJob, Limits } from "./measure-limits";
import {
  failureReason,
  highest,
  median,
  middle,
  phaseCosts,
  readReport,
  watchMemory,
} from "./measure-process";
import type { Cost } from "./measure-process";

const WORK_DIR = join(realpathSync(tmpdir()), "codemap-measure");
const KEPT_INDEXES = join(WORK_DIR, `kept-indexes-${process.pid}`);
const REPO_ROOT = resolve(import.meta.dirname, "..");
const REPOSITORIES = JSON.parse(
  readFileSync(
    process.env.CODEMAP_MEASURE_REPOSITORIES ??
      join(REPO_ROOT, "fixtures/benchmark/repositories.json"),
    "utf8",
  ),
) as Record<string, { url: string; commit: string; everyday: KnownAnswers }>;

const USAGE = `usage: bun run measure [<repository>...] [options]

Repositories: ${Object.keys(REPOSITORIES).join(", ")}, or a folder.
Without one, all of the set.

  --everyday              measure the everyday jobs instead of a full index: first
                          lookup, searches, updates and the MCP server
  --check <commit>        compare dist/index.mjs with this commit in the jobs that have
                          a limit, and fail when one got worse; a job over its limit is
                          measured again, and only the repeat counts
  --build <file|version>  a built dist/index.mjs, or a version from npm; give it
                          twice to compare two builds (default: dist/index.mjs)
  --runs <n>              runs of each build on each repository (default: 3)
  --repeats <n>           with --check: runs of each build for a job that is measured
                          again (default: 10)
  --max-load <n>          before each run, wait until the load average is below n
  --out <file>            where to save all runs as JSON`;

interface Build {
  name: string;
  entry: string;
}

interface Repository {
  name: string;
  folder: string;
  commit: string;
}

interface Run {
  repository: string;
  commit: string;
  build: string;
  load_average: number;
  files?: number;
  total_ms?: number;
  peak_memory_bytes?: number;
  index_bytes?: number;
  phases?: Record<string, Cost>;
  jobs?: Record<string, Cost>;
  repeated?: LimitedJob;
  failure?: { reason: string; phase?: string; job?: string; detail: string };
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

function needsHistory(name: string, everyday: boolean): boolean {
  return everyday && REPOSITORIES[name]?.everyday.full_history === true;
}

function repositoryFolder(name: string, everyday: boolean): string {
  if (!isPinned(name)) return resolve(name);
  const clone = needsHistory(name, everyday) ? `${name}-with-history` : name;
  return join(WORK_DIR, "repositories", clone);
}

function prepareRepository(name: string, everyday: boolean): Repository {
  const folder = repositoryFolder(name, everyday);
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
    const depth = needsHistory(name, everyday) ? [] : ["--depth", "1"];
    git("fetch", "--quiet", "--no-tags", ...depth, pinned.url, pinned.commit);
    git("checkout", "--quiet", "--force", "--detach", pinned.commit);
  }
  git("reset", "--quiet", "--hard", pinned.commit);
  return { name, folder, commit: pinned.commit };
}

function readLimits(): Limits {
  try {
    return parseLimits(readFileSync(join(REPO_ROOT, LIMITS_FILE), "utf8"));
  } catch (error) {
    console.error(
      `${LIMITS_FILE}: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
}

function limitsAt(commit: string): Limits | undefined {
  const file = spawnSync("git", ["show", `${commit}:${LIMITS_FILE}`], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  return file.status === 0 ? (JSON.parse(file.stdout) as Limits) : undefined;
}

function buildCommit(ref: string): Build {
  const git = (...args: string[]) =>
    capture(`find the commit ${ref}`, ["git", ...args], REPO_ROOT);
  const commit = git("rev-parse", "--verify", `${ref}^{commit}`);
  const folder = join(WORK_DIR, "builds", commit);
  const entry = join(folder, "dist/index.mjs");
  if (!existsSync(entry)) {
    console.error(`Building codemap ${ref}…`);
    rmSync(folder, { recursive: true, force: true });
    mkdirSync(folder, { recursive: true });
    const archive = join(folder, "source.tar");
    git("archive", "--output", archive, commit);
    const run = (...command: string[]) =>
      capture(`build codemap ${ref}`, command, folder);
    run("tar", "-xf", archive);
    run(...firewall(), "bun", "install", "--frozen-lockfile");
    run("bun", "run", "build");
  }
  return { name: commit.slice(0, 8), entry };
}

function firewall(): string[] {
  const found = Bun.which("sfw");
  return found ? [found] : [];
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
    capture(
      `install codemap ${spec}`,
      [
        ...firewall(),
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

process.on("exit", () =>
  rmSync(KEPT_INDEXES, { recursive: true, force: true }),
);

let stopRun = (): void => {};
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    stopRun();
    process.exit(1);
  });
}

async function measureEveryday(
  build: Build,
  repository: Repository,
  check?: { keptIndex: string; repeated?: LimitedJob },
): Promise<Run> {
  const load = loadavg()[0]!;
  const jobs = everydayJobs({
    entry: build.entry,
    folder: repository.folder,
    commit: repository.commit,
    known: REPOSITORIES[repository.name]!.everyday,
    check,
  });
  stopRun = () => jobs.stop();
  try {
    return {
      repository: repository.name,
      commit: repository.commit,
      build: build.name,
      load_average: Number(load.toFixed(2)),
      repeated: check?.repeated,
      ...(await jobs.run()),
    };
  } finally {
    stopRun = () => {};
  }
}

async function measureFullIndex(
  build: Build,
  repository: Repository,
): Promise<Run> {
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
  const memory = watchMemory(child.pid);
  const cleanUp = (): void => {
    memory.stop();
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
        memory.peak(),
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
        detail: stderr.slice(-2000),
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

function spread(
  values: (number | undefined)[],
  unit: string,
  divisor: number,
  digits = 2,
): string {
  const known = values.filter((value) => value !== undefined);
  if (known.length === 0) return "–";
  const format = (value: number) => (value / divisor).toFixed(digits);
  const middle = `${format(median(known))} ${unit}`;
  return known.length === 1
    ? middle
    : `${middle} (${format(Math.min(...known))}–${format(Math.max(...known))})`;
}

const seconds = (values: (number | undefined)[]) => spread(values, "s", 1000);
const duration = (values: (number | undefined)[]) =>
  (highest(values) ?? 0) < 1000 ? spread(values, "ms", 1, 0) : seconds(values);
const gigabytes = (values: (number | undefined)[]) =>
  spread(values, "GB", 1024 ** 3);

function change(sides: (number | undefined)[][]): string {
  const [before, after] = sides.map(middle);
  if (before === undefined || after === undefined) return "–";
  if (before === 0 && after > 0) return "from 0";
  if (before === 0) return "+0.0%";
  const percent = (after / before - 1) * 100;
  return `${percent < 0 ? "−" : "+"}${Math.abs(percent).toFixed(1)}%`;
}

function printFailures(runs: Run[]): void {
  for (const { build, failure } of runs) {
    if (failure === undefined) continue;
    const { reason, phase, job, detail } = failure;
    console.log(
      `${build}: ${reason}, ${job === undefined ? `phase: ${phase}` : `job: ${job}\n${detail}`}`,
    );
  }
}

function printTable(runs: Run[], builds: Build[]): void {
  const sides = builds.map(({ name }) =>
    runs.filter((run) => run.build === name && run.failure === undefined),
  );
  const { repository, commit } = runs[0]!;
  const files = runs.find((run) => run.files !== undefined)?.files;
  const size =
    runs[0]!.jobs === undefined ? `, ${files ?? "unknown"} files` : "";
  console.log(`\n${repository} (${commit.slice(0, 8)}${size})`);
  printFailures(runs);
  if (sides.every((side) => side.length === 0)) return;

  const compare = builds.length === 2;
  if (compare) {
    console.log(`Before: ${builds[0]!.name}\nAfter: ${builds[1]!.name}`);
  }
  const everyday = runs[0]!.jobs !== undefined;
  const row = (cells: string[]) => console.log(`| ${cells.join(" | ")} |`);
  const header = [
    everyday ? "Job" : "Phase",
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
  const costRow = (name: string, cost: (run: Run) => Cost | undefined) => {
    const ms = sides.map((side) => side.map((run) => cost(run)?.ms));
    const peaks = sides.map((side) =>
      side.map((run) => cost(run)?.peak_memory_bytes),
    );
    row([
      name,
      ...sides.flatMap((_, i) => [
        everyday ? duration(ms[i]!) : seconds(ms[i]!),
        gigabytes(peaks[i]!),
      ]),
      ...(compare ? [change(ms), change(peaks)] : []),
    ]);
  };
  if (everyday) {
    for (const job of Object.keys(sides.flat()[0]!.jobs!)) {
      costRow(job, (run) => run.jobs?.[job]);
    }
    return;
  }
  const phases = new Set(
    sides.flat().flatMap((run) => Object.keys(run.phases ?? {})),
  );
  phases.delete("other");
  for (const phase of [...phases, "other"]) {
    const ran = sides.flat().some((run) => (run.phases?.[phase]?.ms ?? 0) > 0);
    if (ran) costRow(phase, (run) => run.phases?.[phase]);
  }
  costRow("**Total**", (run) => ({
    ms: run.total_ms!,
    peak_memory_bytes: run.peak_memory_bytes,
  }));
  const sizes = sides.map((side) => side.map((run) => run.index_bytes));
  row([
    "Index size",
    ...sizes.flatMap((bytes) => ["", gigabytes(bytes)]),
    ...(compare ? ["", change(sizes)] : []),
  ]);
}

function compareRuns(
  runs: Run[],
  builds: Build[],
  limits: Limits,
  jobs?: LimitedJob[],
): Compared[] {
  const [before, after] = builds.map(({ name }) =>
    runs
      .filter((run) => run.build === name && run.failure === undefined)
      .map((run) => run.jobs ?? {}),
  );
  return compareJobs(before!, after!, limits, jobs);
}

async function repeatWorse(
  first: Compared[],
  measureAgain: (job: LimitedJob) => Promise<Compared[]>,
): Promise<Compared[]> {
  const repeats: Compared[] = [];
  const jobs = first.filter(isWorthRepeating).map(({ job }) => job);
  for (const job of new Set(jobs)) repeats.push(...(await measureAgain(job)));
  return first.map((compared) => {
    if (!isWorthRepeating(compared)) return compared;
    return repeats.find(
      ({ job, what }) => job === compared.job && what === compared.what,
    )!;
  });
}

const percentText = (percent: number) =>
  Number.isNaN(percent) ? "no value" : `${percent.toFixed(1)} %`;

function printComparison(
  repository: string,
  compared: Compared[],
  first: Compared[],
): void {
  console.log(
    `\n${repository}, median of each build; the change is the median of the changes from run to run\n\n| Job | Measure | Runs of each | Before | After | Change | Limit |\n| --- | --- | ---: | ---: | ---: | ---: | ---: |`,
  );
  for (const row of compared) {
    const { job, what, runs, before, after, percent, limit } = row;
    const [unit, divisor] = what === "CPU time" ? ["ms", 1] : ["MB", 1024 ** 2];
    const cells = [before, after].map(
      (value) => `${(value / divisor).toFixed(0)} ${unit}`,
    );
    console.log(
      `| ${[job, what, runs, ...cells, percentText(percent), `${limit} %`].join(" | ")} |`,
    );
  }
  for (const [i, { job, what, runs, percent }] of first.entries()) {
    const again = compared[i]!;
    if (again === first[i]) continue;
    console.log(
      `\n${job}, ${what}: over the limit with ${percentText(percent)} in ${runs} runs of each build, so it was measured again. Only the ${again.runs} new runs count: ${percentText(again.percent)}.`,
    );
  }
}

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

function wholeNumber(name: string, value: string): number {
  const number = positive(name, value);
  if (!Number.isInteger(number))
    usageError(`--${name} must be a whole number.`);
  return number;
}

function readArguments() {
  try {
    return parseArgs({
      allowPositionals: true,
      options: {
        build: { type: "string", multiple: true },
        runs: { type: "string", default: "3" },
        repeats: { type: "string", default: "10" },
        "max-load": { type: "string" },
        out: { type: "string" },
        everyday: { type: "boolean", default: false },
        check: { type: "string" },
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
  const runs = wholeNumber("runs", values.runs);
  const repeats = wholeNumber("repeats", values.repeats);
  const maxLoad =
    values["max-load"] === undefined
      ? Infinity
      : positive("max-load", values["max-load"]);
  const { check } = values;
  if (check !== undefined && values.build !== undefined) {
    usageError("--check builds the commit itself; leave out --build.");
  }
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

  const everyday = values.everyday || check !== undefined;
  const folder = names.find((name) => !isPinned(name));
  if (everyday && folder !== undefined) {
    usageError(
      `The everyday jobs check known answers, so they need a repository of the set, not ${folder}.`,
    );
  }

  const startedAt = new Date().toISOString();
  const out = resolve(
    values.out ??
      join(WORK_DIR, `result-${startedAt.replaceAll(/[:.]/g, "-")}.json`),
  );
  const measured = names.find((name) =>
    isInside(realPath(repositoryFolder(name, everyday)), realPath(out)),
  );
  if (measured !== undefined) {
    usageError(
      `The result file ${out} is inside ${measured} and would be indexed. Choose another --out.`,
    );
  }
  mkdirSync(dirname(out), { recursive: true });
  const limitsNow = check === undefined ? undefined : readLimits();
  const builds = specs.map(prepareBuild);
  if (check !== undefined) builds.unshift(buildCommit(check));
  const limits =
    check === undefined || limitsNow === undefined
      ? undefined
      : acceptedSince(limitsAt(check), limitsNow);
  const worse: string[] = [];
  mkdirSync(WORK_DIR, { recursive: true });
  const repositories = names.map((name) => prepareRepository(name, everyday));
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
  const measureInTurns = async (
    title: string,
    turns: number,
    measure: (build: Build) => Promise<Run>,
  ): Promise<Run[]> => {
    const measured: Run[] = [];
    for (let i = 0; i < turns; i++) {
      for (const build of i % 2 === 0 ? builds : builds.toReversed()) {
        await waitForQuietMachine(maxLoad);
        const run = await measure(build);
        measured.push(run);
        result.runs.push(run);
        writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`);
        const cost = everyday
          ? ""
          : ` ${seconds([run.total_ms])}, ${gigabytes([run.peak_memory_bytes])},`;
        console.error(
          `${title} ${i + 1}/${turns} ${build.name}: ${run.failure?.reason ?? "ok"},${cost} load ${run.load_average}`,
        );
      }
    }
    return measured;
  };
  for (const repository of repositories) {
    rmSync(KEPT_INDEXES, { recursive: true, force: true });
    mkdirSync(KEPT_INDEXES);
    const measure = (build: Build, repeated?: LimitedJob): Promise<Run> => {
      if (!everyday) return measureFullIndex(build, repository);
      const keptIndex = join(KEPT_INDEXES, String(builds.indexOf(build)));
      return measureEveryday(
        build,
        repository,
        limits && { keptIndex, repeated },
      );
    };
    const firstRuns = await measureInTurns(repository.name, runs, measure);
    if (limits === undefined) {
      printTable(firstRuns, builds);
      continue;
    }
    printFailures(firstRuns);
    if (firstRuns.some((run) => run.failure !== undefined)) continue;
    const first = compareRuns(firstRuns, builds, limits);
    const compared = await repeatWorse(first, async (job) => {
      const again = await measureInTurns(
        `${repository.name}, ${job} again`,
        repeats,
        (build) => measure(build, job),
      );
      printFailures(again);
      return compareRuns(again, builds, limits, [job]);
    });
    printComparison(repository.name, compared, first);
    for (const job of compared.filter(isWorse)) {
      worse.push(describeWorse(repository.name, builds[0]!.name, job));
    }
  }
  console.error(
    `\nAll runs: ${out}\nClones and installed builds stay in ${WORK_DIR}; delete it when you are done.`,
  );
  const prefix = process.env.GITHUB_ACTIONS === "true" ? "::error::" : "";
  for (const line of worse) console.log(`${prefix}${line}`);
  if (
    worse.length > 0 ||
    result.runs.some((run) => run.failure !== undefined)
  ) {
    process.exit(1);
  }
}

await main();
