import { lstatSync, readdirSync } from "node:fs";
import type { Stats } from "node:fs";
import { join } from "node:path";

const SETTLE_MS = 200;
const SETTLE_CHECK_MS = 50;

/**
 * External: the systems name a moved folder but not its files, and don't say
 * whether a path that is gone was a file or a folder.
 */
export function createSettlingPaths(
  isIgnored: (absPath: string) => boolean,
  onSettled: (kind: "change" | "tree", absPath: string) => void,
) {
  let timer: ReturnType<typeof setInterval> | undefined;
  const settling = new Map<string, { since: number; state: string }>();

  const report = (path: string, stats: Stats | undefined) => {
    settling.delete(path);
    const isFolder = stats?.isDirectory() === true;
    onSettled(stats === undefined || isFolder ? "tree" : "change", path);
    if (!isFolder) return;
    for (const name of namesIn(path)) {
      const child = join(path, name);
      if (settling.has(child) || isIgnored(child)) continue;
      report(child, statOf(child));
    }
  };

  const stopWhenEmpty = () => {
    if (settling.size > 0) return;
    clearInterval(timer);
    timer = undefined;
  };

  const settle = () => {
    const now = performance.now();
    for (const [path, seen] of settling) {
      if (now - seen.since < SETTLE_MS) continue;
      const stats = statOf(path);
      const state = stateOf(stats);
      if (state === seen.state) report(path, stats);
      else settling.set(path, { since: now, state });
    }
    stopWhenEmpty();
  };

  const observe = (path: string, isRename: boolean) => {
    const stats = statOf(path);
    if (stats?.isDirectory() && !isRename) return;
    settling.set(path, { since: performance.now(), state: stateOf(stats) });
    timer ??= setInterval(settle, SETTLE_CHECK_MS);
  };

  return {
    observe,
    flush() {
      for (const path of settling.keys()) report(path, statOf(path));
      stopWhenEmpty();
    },
    stop() {
      settling.clear();
      stopWhenEmpty();
    },
  };
}

function statOf(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
}

function stateOf(stats: Stats | undefined): string {
  if (stats === undefined) return "gone";
  return stats.isDirectory() ? "folder" : `${stats.size}:${stats.mtimeMs}`;
}

function namesIn(folder: string): string[] {
  try {
    return readdirSync(folder);
  } catch {
    return [];
  }
}
