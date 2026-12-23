import { lstatSync, readdirSync, watch } from "node:fs";
import type { FSWatcher, Stats } from "node:fs";
import { join, relative, sep } from "node:path";

import { createBusyPaths } from "./busy-paths";
import type { WatchBackend } from "./watcher";

/** A file counts as written once its size and time stay the same this long. */
const SETTLE_MS = 200;
const SETTLE_CHECK_MS = 50;

/**
 * macOS drops events when it can't keep up, and Node hides that. The smallest
 * burst that lost any in our measurements had 60,000 files.
 */
const LOSSY_BURST_EVENTS = 10_000;
/** A burst ends with a second of fewer events. Queries cause some all the time. */
const BURST_EVENTS_PER_SECOND = 1_000;

/**
 * One recursive system watch for the whole tree (FSEvents on macOS,
 * ReadDirectoryChangesW on Windows), so the number of open files does not grow
 * with the project. The system names a moved folder but not its files, and does
 * not say whether a path that is gone was a file or a folder.
 */
export function createNativeBackend(
  isIgnored: (relPath: string) => boolean,
  lossyBurstEvents = LOSSY_BURST_EVENTS,
): WatchBackend {
  let watcher: FSWatcher | undefined;
  let settleTimer: ReturnType<typeof setInterval> | undefined;
  let burstTimer: ReturnType<typeof setTimeout> | undefined;
  const settling = new Map<string, { since: number; state: string }>();
  const busyPaths = createBusyPaths();

  const stop = () => {
    watcher?.close();
    watcher = undefined;
    clearInterval(settleTimer);
    clearTimeout(burstTimer);
    settling.clear();
  };

  return {
    start({ root, onEvent, onError }) {
      const toRel = (path: string) => relative(root, path).split(sep).join("/");

      const settle = () => {
        const now = performance.now();
        for (const [path, seen] of settling) {
          if (now - seen.since < SETTLE_MS) continue;
          const stats = statOf(path);
          const state = stateOf(stats);
          if (state !== seen.state) {
            settling.set(path, { since: now, state });
            continue;
          }
          settling.delete(path);
          const isFile = stats !== undefined && !stats.isDirectory();
          onEvent(isFile ? "change" : "tree", path);
        }
        if (settling.size > 0) return;
        clearInterval(settleTimer);
        settleTimer = undefined;
      };

      const observe = (path: string, isRename: boolean) => {
        const stats = statOf(path);
        if (stats?.isDirectory()) {
          if (!isRename) return;
          for (const name of namesIn(path)) {
            const child = join(path, name);
            if (!isIgnored(toRel(child))) observe(child, true);
          }
        }
        busyPaths.sawChange(path);
        settling.set(path, { since: performance.now(), state: stateOf(stats) });
        settleTimer ??= setInterval(settle, SETTLE_CHECK_MS);
      };

      let burst = 0;
      let lastSecond = 0;
      const endSecond = () => {
        burst += lastSecond;
        const goesOn = lastSecond >= BURST_EVENTS_PER_SECOND;
        lastSecond = 0;
        burstTimer = goesOn ? setTimeout(endSecond, 1000) : undefined;
        if (goesOn) return;
        if (burst > lossyBurstEvents) onEvent("tree", root);
        burst = 0;
      };
      const countEvent = () => {
        lastSecond++;
        burstTimer ??= setTimeout(endSecond, 1000);
      };

      const fail = (error: unknown) => {
        stop();
        onError(error instanceof Error ? error : new Error(String(error)));
      };
      try {
        watcher = watch(root, { recursive: true }, (type, name) => {
          if (typeof name !== "string") {
            onEvent("tree", root);
            return;
          }
          countEvent();
          const path = join(root, name);
          if (!isIgnored(toRel(path))) observe(path, type === "rename");
        });
        watcher.on("error", fail);
      } catch (error) {
        fail(error);
      }
    },
    holdsChange: (isRelevant) =>
      [...settling.keys()].some(
        (path) => !busyPaths.isBusy(path) && isRelevant(path),
      ),
    async stop() {
      stop();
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
