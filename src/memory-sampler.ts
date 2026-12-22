import { spawnSync } from "node:child_process";
import { basename, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

import { CODEMAP_BUILD_OUTPUT_DIR } from "./build-output";

const fromDist =
  basename(dirname(fileURLToPath(import.meta.url))) ===
  CODEMAP_BUILD_OUTPUT_DIR;

const WORKER_URL = new URL(
  fromDist ? "./memory-sampler-worker.mjs" : "./memory-sampler-worker.ts",
  import.meta.url,
);

const PS_TIMEOUT_MS = 1000;

/**
 * Resident memory of a process and everything it started, or `undefined` when
 * the system has no usable `ps` (Windows, BusyBox) or the process is gone.
 */
export function processTreeBytes(rootPid: number): number | undefined {
  const ps = spawnSync("ps", ["-A", "-o", "pid=,ppid=,rss="], {
    encoding: "utf8",
    timeout: PS_TIMEOUT_MS,
  });
  if (ps.status !== 0) return undefined;
  const kilobytes = new Map<number, number>();
  const children = new Map<number, number[]>();
  for (const line of ps.stdout.trim().split("\n")) {
    const [pid, parent, rss] = line.trim().split(/\s+/).map(Number);
    if (![pid, parent, rss].every(Number.isInteger)) return undefined;
    if (pid === ps.pid) continue;
    kilobytes.set(pid, rss);
    children.set(parent, [...(children.get(parent) ?? []), pid]);
  }
  if (!kilobytes.has(rootPid)) return undefined;
  let total = 0;
  const pending = [rootPid];
  for (let pid = pending.pop(); pid !== undefined; pid = pending.pop()) {
    total += kilobytes.get(pid)!;
    pending.push(...(children.get(pid) ?? []));
  }
  return total * 1024;
}

export function ownTreeBytes(): number {
  return processTreeBytes(process.pid) ?? process.memoryUsage.rss();
}

export interface SamplerMemory {
  /** The slot that new samples count for. */
  slot: Int32Array;
  /** The last sample, in bytes. */
  latest: Float64Array;
  /** Highest sample of each slot, in bytes. */
  peaks: Float64Array;
}

/**
 * Samples the memory of this process and its children from a thread of its own,
 * because SQLite blocks the main thread for most of a full index. A slot starts
 * with the last sample before it, so that a short one has a value too.
 */
export function startMemorySampler(slots: number, firstSlot: number) {
  const memory: SamplerMemory = {
    slot: new Int32Array(new SharedArrayBuffer(4)),
    latest: new Float64Array(new SharedArrayBuffer(8)),
    peaks: new Float64Array(new SharedArrayBuffer(8 * slots)),
  };
  const atStart = new Float64Array(slots);
  const use = (slot: number): void => {
    atStart[slot] = Math.max(atStart[slot]!, memory.latest[0]!);
    Atomics.store(memory.slot, 0, slot);
  };
  memory.latest[0] = process.memoryUsage.rss();
  use(firstSlot);
  const worker = new Worker(WORKER_URL, { workerData: memory });
  worker.unref();
  worker.on("error", () => {});
  return {
    use,
    peak: (slot: number) => Math.max(atStart[slot]!, memory.peaks[slot]!),
    stop(): void {
      worker.terminate().catch(() => {});
    },
  };
}
