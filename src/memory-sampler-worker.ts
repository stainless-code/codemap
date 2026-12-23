import { workerData } from "node:worker_threads";

import { ownTreeBytes } from "./memory-sampler";
import type { SamplerMemory } from "./memory-sampler";

const SAMPLE_EVERY_MS = 100;
/** `ps` costs about 20 ms of CPU where many processes run, so only every fifth sample asks it about children. */
const SAMPLES_PER_PS = 5;

const { slot, latest, peaks } = workerData as SamplerMemory;

let samples = 0;

function sample(): void {
  const current = Atomics.load(slot, 0);
  latest[0] =
    samples++ % SAMPLES_PER_PS === 0
      ? ownTreeBytes()
      : process.memoryUsage.rss();
  peaks[current] = Math.max(peaks[current]!, latest[0]);
}

sample();
setInterval(sample, SAMPLE_EVERY_MS);
