import { statSync } from "node:fs";

const POLL_MS = 2_000;
const CHANGED_SINCE_READ = "changed since read";

function statOf(path: string) {
  try {
    return statSync(path, { bigint: true, throwIfNoEntry: false });
  } catch {
    return undefined;
  }
}

function stateOf(stat: ReturnType<typeof statOf>): string | undefined {
  return stat && [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join();
}

export function fileState(path: string): string | undefined {
  return stateOf(statOf(path));
}

export type OuterFiles = ReturnType<typeof createOuterFiles>;

export function createOuterFiles(
  always: readonly string[],
  onChange: () => void,
) {
  let states = new Map(always.map((path) => [path, fileState(path)]));

  const look = (): void => {
    let hasChanged = false;
    for (const [path, before] of states) {
      const now = fileState(path);
      if (now === before) continue;
      states.set(path, now);
      hasChanged = true;
    }
    if (hasChanged) onChange();
  };

  const timer = setInterval(look, POLL_MS);

  return {
    look,
    follow(paths: readonly string[], readAt: number): void {
      const next = new Map<string, string | undefined>();
      for (const path of [...always, ...paths]) {
        if (states.has(path)) {
          next.set(path, states.get(path));
          continue;
        }
        const stat = statOf(path);
        const isRead = stat !== undefined && stat.ctimeMs < BigInt(readAt);
        next.set(path, isRead ? stateOf(stat) : CHANGED_SINCE_READ);
      }
      states = next;
    },
    stop: () => clearInterval(timer),
  };
}
