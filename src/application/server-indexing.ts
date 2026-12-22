import { fork } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { unlinkSync } from "node:fs";
import { basename, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { CODEMAP_BUILD_OUTPUT_DIR } from "../build-output";
import { getCodemapConfig } from "../runtime";
import { indexLockPath, isStaleLock, readIndexLock } from "./index-lock";
import type { IndexResult } from "./types";

/**
 * MCP clients commonly give up on a call after 60 s. Answering at 20 s leaves
 * room for the call itself and lets the client retry within that time.
 */
export const SERVER_INDEX_WAIT_MS = 20_000;

/** Seconds an HTTP client should wait before it repeats a refused call. */
export const INDEX_RETRY_AFTER_SECONDS = 5;

/** The index is still being built; the same call works once it is done. */
export class IndexBuildingError extends Error {
  constructor(progress: string) {
    super(
      `The index is being built${progress}. Repeat the same call in a few seconds.`,
    );
    this.name = "IndexBuildingError";
  }
}

export type IndexChildReply =
  | { ok: true; result: IndexResult | null }
  | { ok: false; error: string };

interface ServerIndexing {
  waitMs: number;
  stop: AbortController;
  child?: ChildProcess;
}

let server: ServerIndexing | undefined;
let firstRun: Promise<void> | undefined;

/**
 * Switch this process to server behaviour: full rebuilds run in a child
 * process, so requests are answered meanwhile, and a call waits for the index
 * for a limited time only.
 */
export function startServerIndexing(waitMs = SERVER_INDEX_WAIT_MS): void {
  server = { waitMs, stop: new AbortController() };
}

/** Test-only escape hatch: back to a process that is not a server. */
export function _resetServerIndexingForTests(): void {
  server = undefined;
  firstRun = undefined;
}

export function isServerIndexing(): boolean {
  return server !== undefined;
}

/** Aborts when the server shuts down, so nothing keeps waiting for a lock. */
export function serverStopSignal(): AbortSignal | undefined {
  return server?.stop.signal;
}

/** Calls that need the index wait for `run`, and go on without it if it fails. */
export function setFirstIndexRun(run: Promise<void>): void {
  firstRun = run.catch((error: unknown) => {
    if (server?.stop.signal.aborted) return;
    const message = error instanceof Error ? error.message : String(error);
    // eslint-disable-next-line no-console -- stdout belongs to the MCP protocol
    console.error(`codemap: the file watcher did not start: ${message}`);
  });
}

/** Stop the running rebuild. The previous index stays as it was. */
export async function stopServerIndexing(): Promise<void> {
  if (server === undefined) return;
  server.stop.abort();
  const { child } = server;
  if (child === undefined) return;
  const lockPath = indexLockPath(getCodemapConfig().stateDir);
  await new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
    child.kill("SIGKILL");
  });
  if (readIndexLock(lockPath)?.pid === child.pid) unlinkSync(lockPath);
}

/**
 * Wait for the first index run, then for `work`. In a server, reject with
 * {@link IndexBuildingError} once the limit is reached; `work` goes on, and
 * `expired()` tells it that nobody is waiting for its answer any more.
 */
export async function withinIndexWait<T>(
  work: (expired: () => boolean) => Promise<T>,
): Promise<T> {
  const waitMs = server?.waitMs;
  if (waitMs === undefined) {
    if (firstRun !== undefined) await firstRun;
    return work(() => false);
  }
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      expired = true;
      reject(new IndexBuildingError(describeProgress()));
    }, waitMs);
    timer.unref?.();
  });
  const waiting = (async () => {
    await firstRun;
    return expired ? limit : work(() => expired);
  })();
  try {
    return await Promise.race([waiting, limit]);
  } finally {
    clearTimeout(timer);
  }
}

function describeProgress(): string {
  const run = readIndexLock(indexLockPath(getCodemapConfig().stateDir));
  if (run === null || isStaleLock(run)) return "";
  if (run.files === undefined) return "";
  const seconds = Math.round((Date.now() - Date.parse(run.started_at)) / 1000);
  return `: ${run.files.done} of ${run.files.total} files after ${seconds} s`;
}

const fromDist =
  basename(dirname(fileURLToPath(import.meta.url))) ===
  CODEMAP_BUILD_OUTPUT_DIR;
const CHILD_PATH = fileURLToPath(
  new URL(
    fromDist ? "./index-child.mjs" : "../index-child.ts",
    import.meta.url,
  ),
);

/** Bring the index up to date in a child process that uses this configuration. */
export function refreshIndexInChild(): Promise<IndexResult | null> {
  const current = server;
  if (current === undefined || current.stop.signal.aborted) {
    return Promise.reject(new Error("The server is shutting down."));
  }
  return new Promise((resolve, reject) => {
    const child = fork(CHILD_PATH, {
      execArgv: [],
      serialization: "advanced",
      // stdout belongs to the MCP protocol.
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    });
    current.child = child;
    let reply: IndexChildReply | undefined;
    child.once("message", (message) => {
      reply = message as IndexChildReply;
    });
    const settle = (failure: string) => {
      current.child = undefined;
      if (reply?.ok) resolve(reply.result);
      else reject(new Error(reply?.error ?? failure));
    };
    child.once("error", (error) => settle(error.message));
    child.once("exit", (code, signal) =>
      settle(`The index run stopped early (${signal ?? `exit code ${code}`}).`),
    );
    child.send(getCodemapConfig());
  });
}
