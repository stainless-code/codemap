const PAUSE_MS = 1_000;
const BUSY_AFTER_MS = 10_000;

export interface BusyPaths {
  sawChange(path: string): void;
  isBusy(path: string): boolean;
}

export function createBusyPaths(now = () => performance.now()): BusyPaths {
  const runs = new Map<string, { first: number; last: number }>();
  let cleanedAt = now();
  return {
    sawChange(path) {
      const at = now();
      if (at - cleanedAt > PAUSE_MS) {
        cleanedAt = at;
        for (const [other, { last }] of runs) {
          if (at - last > PAUSE_MS) runs.delete(other);
        }
      }
      const run = runs.get(path);
      if (run === undefined || at - run.last > PAUSE_MS) {
        runs.set(path, { first: at, last: at });
      } else {
        run.last = at;
      }
    },
    isBusy(path) {
      const run = runs.get(path);
      return (
        run !== undefined &&
        now() - run.last <= PAUSE_MS &&
        run.last - run.first >= BUSY_AFTER_MS
      );
    },
  };
}
