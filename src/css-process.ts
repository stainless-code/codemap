import { fork } from "node:child_process";
import type { ChildProcess, ForkOptions } from "node:child_process";
import { statSync } from "node:fs";
import { extname, join } from "node:path";

import {
  MAX_PARSE_TIMEOUT_MS,
  computeParseTimeoutMs,
} from "./application/parse-timeout";
import { parseWorkerInput } from "./parse-worker-core";
import type { WorkerInput } from "./parse-worker-core";
import type { ParsedFile } from "./parsed-types";

/**
 * Lightning CSS aborts the whole process on a Rust panic or a native stack
 * overflow, also from a worker thread, and neither can be caught. Stylesheets
 * are therefore parsed in child processes. A child sends `CSS_PROCESS_READY`
 * once, then one {@link ParsedFile} per stylesheet before it starts the next,
 * so the first file without a result is the one that stopped it.
 */
export const CSS_PROCESS_READY = "ready";

/**
 * `-c 0`: a crash makes Linux dump the memory of the process, which takes half
 * a minute for Bun. `-t`: seconds of CPU time, so that a child stuck in native
 * code ends even if codemap was killed and can't stop it. Node can't set
 * either limit, so a shell does and then becomes the child process.
 */
const LIMITED_PROCESS: ForkOptions =
  process.platform === "win32"
    ? { execArgv: [] }
    : {
        execPath: "/bin/sh",
        execArgv: [
          "-c",
          'ulimit -c 0; ulimit -t 600 2>/dev/null; exec "$0" "$@"',
          process.execPath,
        ],
      };

const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
const running = new Set<ChildProcess>();

function killRunning(): void {
  for (const child of running) child.kill("SIGKILL");
}

function killRunningOnSignal(signal: NodeJS.Signals): void {
  killRunning();
  // Without another listener the signal would have ended this process.
  if (process.listenerCount(signal) > 1) return;
  process.off(signal, killRunningOnSignal);
  process.kill(process.pid, signal);
}

function track(child: ChildProcess): void {
  if (running.size === 0) {
    process.on("exit", killRunning);
    for (const signal of STOP_SIGNALS) process.on(signal, killRunningOnSignal);
  }
  running.add(child);
}

function stop(child: ChildProcess): void {
  child.kill("SIGKILL");
  running.delete(child);
  if (running.size > 0) return;
  process.off("exit", killRunning);
  for (const signal of STOP_SIGNALS) process.off(signal, killRunningOnSignal);
}

export function isStylesheet(path: string): boolean {
  return extname(path).toLowerCase() === ".css";
}

function timeoutFor({ projectRoot }: WorkerInput, relPath: string): number {
  let size = 0;
  try {
    size = statSync(join(projectRoot, relPath)).size;
  } catch {
    // Unreadable or gone: the child reports it, the shortest limit is enough.
  }
  return computeParseTimeoutMs(size);
}

interface ProcessRun {
  parsed: ParsedFile[];
  /** Why the file after the last parsed one has no result. */
  failure?: string;
  started: boolean;
}

/** One child process, until all files are parsed or one of them stops it. */
function runCssProcess(
  workerPath: string,
  input: WorkerInput,
): Promise<ProcessRun> {
  const { files } = input;
  let child: ChildProcess;
  try {
    child = fork(workerPath, {
      ...LIMITED_PROCESS,
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      // An editor starts the MCP server without a console, so on Windows the
      // child would open a window of its own.
      windowsHide: true,
    });
  } catch {
    return Promise.resolve({ parsed: [], started: false });
  }
  track(child);

  return new Promise((resolve) => {
    const parsed: ParsedFile[] = [];
    let started = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (failure?: string): void => {
      clearTimeout(timer);
      child.removeAllListeners().on("error", () => {});
      stop(child);
      resolve({ parsed, failure, started });
    };
    const crashed = () => finish("the CSS parser crashed on this file");
    const limit = (timeoutMs: number): void => {
      clearTimeout(timer);
      const waitingFor = parsed.length;
      timer = setTimeout(() => {
        // Read results that arrived while this process was busy.
        setImmediate(() => {
          if (parsed.length === waitingFor) {
            finish(`parse timed out after ${timeoutMs}ms`);
          }
        });
      }, timeoutMs);
    };

    limit(MAX_PARSE_TIMEOUT_MS);
    child.on("error", crashed);
    // Comes after the last message, unlike "exit".
    child.on("disconnect", crashed);
    child.on("message", (message) => {
      if (message === CSS_PROCESS_READY) {
        started = true;
        child.send(input, (error) => error && crashed());
      } else {
        parsed.push(message as ParsedFile);
        if (parsed.length === files.length) return finish();
      }
      limit(timeoutFor(input, files[parsed.length]!));
    });
  });
}

async function parseBatch(
  workerPath: string,
  input: WorkerInput,
): Promise<ParsedFile[]> {
  const results: ParsedFile[] = [];
  while (results.length < input.files.length) {
    const rest = { ...input, files: input.files.slice(results.length) };
    const { parsed, failure, started } = await runCssProcess(workerPath, rest);
    if (!started) return results.concat(parseWorkerInput(rest).results);
    results.push(...parsed);
    if (failure === undefined) continue;
    const files = [rest.files[parsed.length]!];
    const [failed] = parseWorkerInput({
      ...rest,
      files,
      textOnly: true,
    }).results;
    results.push({ ...failed!, parseError: failure });
  }
  return results;
}

/** Parse stylesheets in up to `maxProcesses` children, `batchSize` files each. */
export async function parseStylesheets(
  input: WorkerInput,
  options: { workerPath: string; maxProcesses: number; batchSize: number },
): Promise<ParsedFile[]> {
  const { workerPath, maxProcesses, batchSize } = options;
  const batches: string[][] = [];
  for (let i = 0; i < input.files.length; i += batchSize) {
    batches.push(input.files.slice(i, i + batchSize));
  }
  const results: ParsedFile[][] = [];
  let next = 0;
  const lane = async (): Promise<void> => {
    while (next < batches.length) {
      const index = next++;
      const files = batches[index]!;
      results[index] = await parseBatch(workerPath, { ...input, files });
    }
  };
  await Promise.all(Array.from({ length: maxProcesses }, lane));
  return results.flat();
}
