import { watch } from "node:fs";
import type { FSWatcher } from "node:fs";
import { join, relative, sep } from "node:path";

import { createSettlingPaths } from "./settling-paths";
import type { WatchBackend } from "./watcher";

/**
 * External: macOS drops events when it can't keep up, and Node hides that. The
 * smallest burst that lost any in our measurements had 60,000 files.
 */
const LOSSY_BURST_EVENTS = 10_000;
const BURST_EVENTS_PER_SECOND = 1_000;

export function createNativeBackend(
  isIgnored: (relPath: string) => boolean,
  lossyBurstEvents = LOSSY_BURST_EVENTS,
): WatchBackend {
  let watcher: FSWatcher | undefined;
  let burstTimer: ReturnType<typeof setTimeout> | undefined;
  let settling: ReturnType<typeof createSettlingPaths> | undefined;

  const stop = () => {
    watcher?.close();
    watcher = undefined;
    clearTimeout(burstTimer);
    settling?.stop();
  };

  return {
    start({ root, onSeen, onEvent, onError }) {
      const isIgnoredPath = (path: string) =>
        isIgnored(relative(root, path).split(sep).join("/"));
      const { observe } = (settling = createSettlingPaths(
        isIgnoredPath,
        onEvent,
      ));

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
          onSeen(path);
          if (!isIgnoredPath(path)) observe(path, type === "rename");
        });
        watcher.on("error", fail);
      } catch (error) {
        fail(error);
      }
    },
    seesMarkers: () => watcher !== undefined,
    flush: () => settling?.flush(),
    async stop() {
      stop();
    },
  };
}
