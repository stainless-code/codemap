import { debuglog } from "node:util";

const debug = debuglog("codemap-sqlite");
const MAX_RETRIES = 3;

function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function retrySqliteBusy<T>(
  operation: string,
  run: () => T,
  {
    wait = sleep,
    random = Math.random,
    canRetry = () => true,
  }: {
    wait?: (ms: number) => void;
    random?: () => number;
    canRetry?: () => boolean;
  } = {},
): T {
  for (let retries = 0; ; retries++) {
    try {
      return run();
    } catch (error) {
      const code =
        error instanceof Error && "code" in error ? error.code : undefined;
      if (
        (code !== "SQLITE_BUSY" &&
          code !== "SQLITE_BUSY_RECOVERY" &&
          code !== "SQLITE_BUSY_TIMEOUT") ||
        !canRetry()
      ) {
        throw error;
      }
      if (retries === MAX_RETRIES) {
        throw new Error(
          `SQLite database is locked (SQLITE_BUSY) during ${operation} after ${MAX_RETRIES + 1} attempts. Retry when the other process releases its lock.`,
          { cause: error },
        );
      }
      const base = 20 * 2 ** retries;
      const delay = base + Math.floor(random() * base);
      debug(
        "SQLITE_BUSY retry %d/%d during %s in %d ms",
        retries + 1,
        MAX_RETRIES,
        operation,
        delay,
      );
      wait(delay);
    }
  }
}
