import { workerData } from "node:worker_threads";

import { ownTreeBytes } from "./memory-sampler";
import type { SamplerMemory } from "./memory-sampler";

const SAMPLE_EVERY_MS = 100;

const { slot, latest, peaks } = workerData as SamplerMemory;

function sample(): void {
  const current = Atomics.load(slot, 0);
  latest[0] = ownTreeBytes();
  peaks[current] = Math.max(peaks[current]!, latest[0]);
}

sample();
setInterval(sample, SAMPLE_EVERY_MS);
