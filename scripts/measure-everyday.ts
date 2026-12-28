import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import type { LimitedJob } from "./measure-limits";
import {
  failureReason,
  highest,
  lowest,
  middle,
  phaseCosts,
  readReport,
  watchMemory,
} from "./measure-process";
import type { Cost } from "./measure-process";

export interface KnownAnswers {
  symbol: string;
  file: string;
  line: number;
  imported: { file: string; by: number };
  edits: string;
  full_history?: boolean;
}

export interface EverydayResult {
  jobs: Record<string, Cost>;
  failure?: { reason: string; job: string; detail: string };
}

const MANY_EDITS = 100;
const SHORT_JOB_REPEATS = 4;
const FIRST_ANSWER_LIMIT_MS = 15 * 60_000;
const RETRY_AFTER_MS = 200;
const STATE_DIR = ".codemap-measured";
const EDITED =
  "SELECT file_path FROM symbols WHERE name GLOB 'codemapMeasured*'";
const CODE_FILES = ["js", "jsx", "mjs", "cjs", "ts", "tsx", "mts", "cts"].map(
  (extension) => `*.${extension}`,
);

class JobFailure extends Error {
  constructor(
    readonly reason: string,
    readonly detail: string,
  ) {
    super(reason);
  }
}

type Check = (answer: unknown) => boolean;

function assertAnswer(text: string, isRight: Check): void {
  let answer: unknown;
  try {
    answer = JSON.parse(text);
  } catch {
    throw new JobFailure("wrong answer", text.slice(0, 2000));
  }
  if (!isRight(answer)) {
    throw new JobFailure("wrong answer", text.slice(0, 2000));
  }
}

function rowsOf(answer: unknown): Record<string, unknown>[] {
  const rows = Array.isArray(answer)
    ? answer
    : (answer as { matches?: unknown } | null)?.matches;
  return Array.isArray(rows) ? rows : [];
}

export function everydayJobs(options: {
  entry: string;
  folder: string;
  commit: string;
  known: KnownAnswers;
  check?: { keptIndex: string; repeated?: LimitedJob };
}) {
  const { entry, folder, commit, known, check } = options;
  const onlyLimited = check !== undefined;
  const repeated = check?.repeated;
  const repeats = onlyLimited ? SHORT_JOB_REPEATS : 1;
  const stateDir = join(folder, STATE_DIR);
  const reportPath = `${folder}-performance.json`;
  const jobs: Record<string, Cost> = {};
  const codemap = [entry, "--root", folder, "--state-dir", stateDir];
  let current = "";
  let stopProcess = (): void => {};

  const git = (...args: string[]): string => {
    const result = spawnSync("git", args, {
      cwd: folder,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
      env: {
        ...process.env,
        GIT_AUTHOR_DATE: "2026-12-22T12:00:00Z",
        GIT_COMMITTER_DATE: "2026-12-22T12:00:00Z",
      },
    });
    if (result.status !== 0) {
      throw new JobFailure(`git ${args[0]} failed`, result.stderr);
    }
    return result.stdout;
  };
  // Until then, every `git status` reads the files again that are as new as
  // Git's index: https://git-scm.com/docs/racy-git
  const letGitSettle = async (): Promise<void> => {
    await Bun.sleep(1100);
    git("status", "--porcelain");
  };
  const paths = (output: string) => output.split("\0").filter(Boolean);

  const isAt = (file: string, line?: number): Check => {
    return (answer) =>
      rowsOf(answer).some(
        (row) =>
          row.file_path === file &&
          (line === undefined || row.line_start === line),
      );
  };
  const isLookup = isAt(known.file, known.line);
  const isRecipe: Check = (answer) =>
    rowsOf(answer).some(
      (row) =>
        row.to_path === known.imported.file && row.fan_in === known.imported.by,
    );
  const isImpact: Check = (answer) => {
    const callers = paths(
      git(
        "grep",
        "-lzE",
        `(^|[^A-Za-z0-9_$])${known.symbol}\\(`,
        "--",
        ...CODE_FILES,
      ),
    );
    const others = (files: unknown[]) =>
      [...new Set(files)].filter((file) => file !== known.file).sort();
    const calls = rowsOf(answer).filter((row) => row.edge === "called_by");
    const found = others(calls.map((row) => row.file_path));
    return found.length > 0 && found.join("\n") === others(callers).join("\n");
  };

  async function runCli(
    args: string[],
    env: Record<string, string> = {},
  ): Promise<Cost & { stdout: string }> {
    const start = performance.now();
    const child = Bun.spawn(["node", ...codemap, ...args], {
      cwd: folder,
      env: { ...process.env, ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    const memory = onlyLimited ? undefined : watchMemory(child.pid);
    stopProcess = () => child.kill("SIGKILL");
    try {
      const [stdout, stderr] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      const ms = Math.round(performance.now() - start);
      if (child.exitCode !== 0) {
        const exit = String(child.signalCode ?? `exit code ${child.exitCode}`);
        throw new JobFailure(
          failureReason(stderr, exit),
          `${stdout.slice(-1000)}${stderr.slice(-1000)}`,
        );
      }
      const usage = child.resourceUsage();
      return {
        ms,
        cpu_ms: usage && Number(usage.cpuTime.total) / 1000,
        peak_memory_bytes: highest([memory?.peak(), usage?.maxRSS]),
        stdout,
      };
    } finally {
      memory?.stop();
      stopProcess = () => {};
    }
  }

  const isRepeatDone = (): boolean =>
    repeated !== undefined && jobs[repeated] !== undefined;

  async function job(
    name: string,
    run: () => Promise<Cost>,
    times = 1,
  ): Promise<void> {
    if (isRepeatDone()) return;
    current = name;
    if (repeated !== undefined && name !== repeated) {
      await run();
      return;
    }
    const costs: Cost[] = [];
    for (let i = 0; i < times; i++) costs.push(await run());
    jobs[name] = {
      ...costs[0]!,
      ms: Math.min(...costs.map((cost) => cost.ms)),
      cpu_ms: lowest(costs.map((cost) => cost.cpu_ms)),
      peak_memory_bytes: middle(costs.map((cost) => cost.peak_memory_bytes)),
    };
  }

  const cliJob = (
    name: string,
    args: string[],
    isRight: Check,
    times = repeats,
  ) =>
    job(
      name,
      async () => {
        const { stdout, ...cost } = await runCli(args);
        assertAnswer(stdout, isRight);
        return cost;
      },
      times,
    );

  const fullIndexJob = (name: string, ...options: string[]) =>
    job(name, async () => {
      const { stdout: _, ...cost } = await runCli(
        ["--full", "--performance", ...options],
        { CODEMAP_PERFORMANCE_JSON: reportPath },
      );
      return {
        ...cost,
        index_bytes: statSync(join(stateDir, "index.db")).size,
        phases: phaseCosts(readReport(reportPath), cost.ms),
      };
    });

  async function withServer(
    use: (
      ask: (tool: string, args: object, isRight: Check) => Promise<Cost>,
    ) => Promise<void>,
  ): Promise<void> {
    let start = performance.now();
    const transport = new StdioClientTransport({
      command: "node",
      args: [...codemap, "mcp"],
      cwd: folder,
      env: process.env as Record<string, string>,
      stderr: "ignore",
    });
    const client = new Client({ name: "codemap-measure", version: "1.0.0" });
    const connected = client.connect(transport);
    const pid = transport.pid;
    const memory = pid === null ? undefined : watchMemory(pid);
    stopProcess = () => {
      // SIGTERM: the server also ends the child that builds its index.
      if (pid !== null) process.kill(pid, "SIGTERM");
    };
    const call = async (tool: string, args: object) => {
      const result = await client.callTool({
        name: tool,
        arguments: args as Record<string, unknown>,
      });
      const [first] = result.content as { text?: string }[];
      return { text: first?.text ?? "", isError: result.isError === true };
    };
    try {
      await connected.catch((error: unknown) => {
        throw new JobFailure("the server did not start", String(error));
      });
      await use(async (tool, args, isRight) => {
        const deadline = start + FIRST_ANSWER_LIMIT_MS;
        for (;;) {
          const { text, isError } = await call(tool, args).catch(
            (error: unknown) => {
              throw new JobFailure("the server gave no answer", String(error));
            },
          );
          if (
            isError &&
            /being built/.test(text) &&
            performance.now() < deadline
          ) {
            await Bun.sleep(RETRY_AFTER_MS);
            continue;
          }
          const ms = Math.round(performance.now() - start);
          assertAnswer(text, isRight);
          const cost = { ms, peak_memory_bytes: memory?.takePeak() };
          start = performance.now();
          return cost;
        }
      });
    } finally {
      memory?.stop();
      await client.close().catch(() => {});
      stopProcess = () => {};
    }
  }

  const edit = (file: string, id: number): void =>
    appendFileSync(
      join(folder, file),
      `\nfunction codemapMeasured${id}() {}\n`,
    );

  function filesToEdit(): string[] {
    const files = paths(git("ls-files", "-z", "--", known.edits)).filter(
      (file) =>
        /\.(ts|tsx|js)$/.test(file) &&
        !file.endsWith(".d.ts") &&
        file !== known.imported.file,
    );
    const step = Math.max(1, Math.floor(files.length / MANY_EDITS));
    return files.filter((_, i) => i % step === 0).slice(0, MANY_EDITS);
  }

  const updateJob = (
    name: string,
    files: string[],
    firstId: number,
    times = 1,
  ) =>
    job(
      name,
      async () => {
        for (const [i, file] of files.entries()) edit(file, firstId + i);
        const { stdout, ...cost } = await runCli([]);
        const isExpected =
          stdout.includes(`Incremental: ${files.length} changed, 0 deleted`) ||
          stdout.includes(
            `${files.length} files changed, a full rebuild is faster`,
          );
        if (!isExpected) {
          throw new JobFailure("wrong answer", stdout.slice(0, 2000));
        }
        const check = await runCli([
          "query",
          "--no-auto-index",
          "--json",
          EDITED,
        ]);
        const edited = [...new Set([known.imported.file, ...files])].sort();
        assertAnswer(check.stdout, (answer) => {
          const found = rowsOf(answer).map((row) => String(row.file_path));
          return [...new Set(found)].sort().join("\n") === edited.join("\n");
        });
        return cost;
      },
      times,
    );

  async function measureFirstLookups(): Promise<void> {
    await cliJob(
      "First lookup without an index, recipe",
      [
        "query",
        "--json",
        "--recipe",
        "find-call-sites",
        "--params",
        `callee=${known.symbol}`,
      ],
      isImpact,
    );
    rmSync(stateDir, { recursive: true, force: true });
    await cliJob("First lookup without an index, `show`", show, isLookup);
    await fullIndexJob("Full index with clones", "--with-clones");
    rmSync(stateDir, { recursive: true, force: true });
  }

  async function measureServer(): Promise<void> {
    const impact = {
      target: known.symbol,
      direction: "up",
      depth: 1,
      limit: 1_000,
      format: "json",
    };
    await withServer(async (ask) => {
      await job("MCP: start to first answer, with an index", () =>
        ask("show", { name: known.symbol }, isLookup),
      );
      await job("MCP: symbol lookup", () =>
        ask("show", { name: known.symbol }, isLookup),
      );
      await job("MCP: impact", () => ask("impact", impact, isImpact));
      await job("MCP: recipe over all files", () =>
        ask("query_recipe", { recipe: "fan-in" }, isRecipe),
      );
    });
  }

  function commitWithGate(): void {
    writeFileSync(
      join(stateDir, "config.json"),
      JSON.stringify({
        gates: [
          {
            name: "edited",
            sql: EDITED,
            scope: "introduced",
            max: MANY_EDITS,
            level: "error",
          },
        ],
      }),
    );
    git("add", "--", STATE_DIR);
    git(
      "-c",
      "user.name=codemap",
      "-c",
      "user.email=codemap@example.com",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.hooksPath=/dev/null",
      "commit",
      "--quiet",
      "--all",
      "--message",
      "measure",
    );
  }

  const show = ["show", known.symbol, "--json"];

  async function runAll(): Promise<void> {
    if (!onlyLimited) await measureFirstLookups();
    if (check?.repeated === undefined || check.repeated === "Full index") {
      await fullIndexJob("Full index");
    } else {
      renameSync(check.keptIndex, stateDir);
      await runCli([]);
    }

    await cliJob("CLI: symbol lookup", show, isLookup);
    await cliJob(
      "CLI: impact",
      ["impact", known.symbol, "--direction", "up", "--depth", "1", "--json"],
      isImpact,
    );
    await cliJob(
      "CLI: recipe over all files",
      ["query", "--json", "--recipe", "fan-in"],
      isRecipe,
    );
    if (!onlyLimited) await measureServer();

    const { file } = known.imported;
    await updateJob("Update after 1 edited file", [file], 0, repeats);
    if (isRepeatDone()) return;
    commitWithGate();
    await letGitSettle();
    if (onlyLimited) {
      await runCli([]);
    } else {
      await cliJob(
        "First query after a commit",
        ["show", "codemapMeasured0", "--json"],
        isAt(file),
      );
    }
    const many = filesToEdit();
    await updateJob("Update after many edited files", many, 1);
    const gate = (name: string, times: number) =>
      cliJob(
        `${name} \`gate --base\``,
        ["gate", "--base", "HEAD", "--json"],
        (answer) => {
          const { gates } = answer as { gates?: { rows: unknown }[] };
          const found = rowsOf(gates?.[0]?.rows).map((row) => row.file_path);
          return found.sort().join("\n") === [...many].sort().join("\n");
        },
        times,
      );
    removeBaseCopies();
    await gate("First", 1);
    await gate("Second", repeats);

    if (onlyLimited) return;
    cleanClone();
    await withServer((ask) =>
      job("MCP: start to first answer, without an index", () =>
        ask("show", { name: known.symbol }, isLookup),
      ),
    );
  }

  function resetFiles(): void {
    git("reset", "--quiet", "--hard", commit);
  }

  function keepIndex(target: string): void {
    resetFiles();
    if (!existsSync(stateDir)) return;
    rmSync(target, { recursive: true, force: true });
    renameSync(stateDir, target);
  }

  function cleanClone(): void {
    resetFiles();
    removeBaseCopies();
    for (const written of [stateDir, reportPath]) {
      rmSync(written, { recursive: true, force: true });
    }
  }

  function removeBaseCopies(): void {
    // External: 0.16.0 keeps them in `.codemap`, whatever the state folder is.
    for (const holder of [stateDir, join(folder, ".codemap")]) {
      rmSync(join(holder, "audit-cache"), { recursive: true, force: true });
    }
  }

  return {
    stop(): void {
      try {
        stopProcess();
      } catch {
        // It has ended by itself.
      }
      cleanClone();
    },
    async run(): Promise<EverydayResult> {
      cleanClone();
      try {
        await letGitSettle();
        await runAll();
        return { jobs };
      } catch (error) {
        if (!(error instanceof JobFailure)) throw error;
        const { reason, detail } = error;
        return { jobs, failure: { reason, job: current, detail } };
      } finally {
        if (check !== undefined) keepIndex(check.keptIndex);
        cleanClone();
      }
    },
  };
}
