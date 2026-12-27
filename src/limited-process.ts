import type { ForkOptions } from "node:child_process";

/**
 * `-c 0`: a crash makes Linux dump the memory of the process, which takes half
 * a minute for Bun. `-t`: seconds of CPU time, so a child stuck in native code
 * ends even if codemap was killed.
 */
export const LIMITED_PROCESS: Pick<ForkOptions, "execArgv" | "execPath"> =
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
