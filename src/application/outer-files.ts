import { statSync } from "node:fs";
import type { Stats } from "node:fs";

const POLL_MS = 2_000;
export const CHANGED_SINCE_READ = "changed since read";
/** External: some file systems store times in steps of two seconds. */
export const TIME_STEP_MS = 2_000;

function statOf(path: string) {
  try {
    return statSync(path, { throwIfNoEntry: false });
  } catch {
    return undefined;
  }
}

function stateOf(stat: Stats): string {
  return `${stat.ino},${stat.size},${stat.mtimeMs},${stat.ctimeMs}`;
}

export function fileState(path: string): string | undefined {
  const stat = statOf(path);
  return stat && stateOf(stat);
}

export function fileStateBefore(
  path: string,
  readAt: number,
): string | undefined {
  const stat = statOf(path);
  if (stat === undefined) return undefined;
  const step = stat.ctimeMs % 1_000 === 0 ? TIME_STEP_MS : 0;
  return stat.ctimeMs + step < readAt ? stateOf(stat) : CHANGED_SINCE_READ;
}

export type OuterFiles = ReturnType<typeof createOuterFiles>;

export function createOuterFiles(
  always: readonly string[],
  onChange: (changed: readonly string[]) => void,
) {
  let states = new Map(always.map((path) => [path, fileState(path)]));

  const look = (): void => {
    const changed: string[] = [];
    for (const [path, before] of states) {
      const now = fileState(path);
      if (now === before) continue;
      states.set(path, now);
      changed.push(path);
    }
    if (changed.length > 0) onChange(changed);
  };

  const timer = setInterval(look, POLL_MS);

  return {
    look,
    follow(
      paths: readonly string[],
      readAt: number,
      known: ReadonlyMap<string, string> = new Map(),
    ): void {
      const next = new Map<string, string | undefined>();
      for (const path of [...always, ...paths]) {
        if (states.has(path)) {
          next.set(path, states.get(path));
          continue;
        }
        next.set(path, fileStateBefore(path, readAt) ?? CHANGED_SINCE_READ);
      }
      states = new Map([...next, ...known]);
    },
    stop: () => clearInterval(timer),
  };
}
