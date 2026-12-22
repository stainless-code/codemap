import { processTreeBytes } from "../src/memory-sampler";

const SAMPLE_EVERY_MS = 100;

export interface Cost {
  ms: number;
  peak_memory_bytes?: number;
}

export function highest(values: (number | undefined)[]): number | undefined {
  const known = values.filter((value) => value !== undefined);
  return known.length === 0 ? undefined : Math.max(...known);
}

/** Peak memory of a process and its children, seen from outside. */
export function watchMemory(pid: number) {
  let peak: number | undefined;
  const sample = (): void => {
    peak = highest([peak, processTreeBytes(pid)]);
  };
  const timer = setInterval(sample, SAMPLE_EVERY_MS);
  return {
    peak: () => peak,
    stop: () => clearInterval(timer),
    /** The peak since the last call, with a sample of right now. */
    takePeak(): number | undefined {
      sample();
      const taken = peak;
      peak = undefined;
      return taken;
    },
  };
}

export function failureReason(stderr: string, exit: string): string {
  if (/out of memory|cannot allocate memory/i.test(stderr)) {
    return "out of memory";
  }
  if (exit === "SIGKILL") return "killed (SIGKILL), perhaps out of memory";
  return `failed (${exit})`;
}
