import { describe, expect, it, spyOn } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  _resetWatchStateForTests,
  catchUpWithDisk,
  createDebouncer,
  drainWatchSync,
  getWatchSyncState,
  isWatchActive,
  runWatchLoop,
  shouldIndexPath,
} from "./watcher";
import type { WatchBackend } from "./watcher";

describe("shouldIndexPath", () => {
  const exclude = new Set(["node_modules", ".git", "dist", "build"]);

  it("accepts indexed extensions", () => {
    for (const p of [
      "src/foo.ts",
      "src/foo.tsx",
      "src/foo.js",
      "src/foo.jsx",
      "src/foo.mts",
      "src/foo.cts",
      "src/foo.mjs",
      "src/foo.cjs",
      "src/foo.css",
      "README.md",
      "package.json",
      "tsconfig.json",
    ]) {
      expect(shouldIndexPath(p, exclude)).toBe(true);
    }
  });

  it("rejects unindexed extensions", () => {
    for (const p of ["src/foo.txt", "src/foo.png"]) {
      expect(shouldIndexPath(p, exclude)).toBe(false);
    }
  });

  it("accepts project-local recipe sql + md", () => {
    expect(shouldIndexPath(".codemap/recipes/foo.sql", exclude)).toBe(true);
    expect(shouldIndexPath(".codemap/recipes/foo.md", exclude)).toBe(true);
  });

  it("accepts custom state-dir recipe paths", () => {
    expect(
      shouldIndexPath(".cm/recipes/team.sql", exclude, ".cm/recipes/"),
    ).toBe(true);
  });

  it("rejects .codemap.db and other dot-prefixed files", () => {
    expect(shouldIndexPath(".codemap/codemap.db", exclude)).toBe(false);
    expect(shouldIndexPath(".codemap/codemap.db-wal", exclude)).toBe(false);
  });

  it("rejects paths inside excluded dirs", () => {
    expect(shouldIndexPath("node_modules/foo/bar.ts", exclude)).toBe(false);
    expect(shouldIndexPath("dist/bundle.js", exclude)).toBe(false);
    expect(shouldIndexPath(".git/HEAD", exclude)).toBe(false);
    expect(shouldIndexPath("packages/a/node_modules/b/c.ts", exclude)).toBe(
      false,
    );
  });

  it("rejects empty / dot path", () => {
    expect(shouldIndexPath("", exclude)).toBe(false);
    expect(shouldIndexPath(".", exclude)).toBe(false);
  });

  it("excludeDirNames is exact-match (substring not enough)", () => {
    expect(shouldIndexPath("distill/foo.ts", exclude)).toBe(true);
  });
});

describe("createDebouncer", () => {
  it("coalesces a burst into one flush", async () => {
    const flushes: ReadonlySet<string>[] = [];
    const d = createDebouncer((paths) => flushes.push(paths), 30);
    d.trigger("a.ts");
    d.trigger("b.ts");
    d.trigger("a.ts");
    expect(d.pendingSize()).toBe(2);
    await new Promise((r) => setTimeout(r, 80));
    expect(flushes).toHaveLength(1);
    expect([...flushes[0]!].sort()).toEqual(["a.ts", "b.ts"]);
    expect(d.pendingSize()).toBe(0);
  });

  it("resets the timer on every trigger (sliding window)", async () => {
    const flushes: ReadonlySet<string>[] = [];
    const d = createDebouncer((paths) => flushes.push(paths), 50);
    d.trigger("a.ts");
    await new Promise((r) => setTimeout(r, 30));
    d.trigger("b.ts");
    await new Promise((r) => setTimeout(r, 30));
    expect(flushes).toHaveLength(0);
    await new Promise((r) => setTimeout(r, 40));
    expect(flushes).toHaveLength(1);
    expect([...flushes[0]!].sort()).toEqual(["a.ts", "b.ts"]);
  });

  it("flushNow forces immediate flush + clears pending", () => {
    const flushes: ReadonlySet<string>[] = [];
    const d = createDebouncer((paths) => flushes.push(paths), 999_999);
    d.trigger("a.ts");
    d.flushNow();
    expect(flushes).toHaveLength(1);
    expect(d.pendingSize()).toBe(0);
  });

  it("flushNow on empty pending is a no-op", () => {
    const flushes: ReadonlySet<string>[] = [];
    const d = createDebouncer((paths) => flushes.push(paths), 999_999);
    d.flushNow();
    expect(flushes).toHaveLength(0);
  });

  it("reset clears pending without firing", () => {
    const flushes: ReadonlySet<string>[] = [];
    const d = createDebouncer((paths) => flushes.push(paths), 999_999);
    d.trigger("a.ts");
    d.reset();
    expect(d.pendingSize()).toBe(0);
    expect(flushes).toHaveLength(0);
  });
});

describe("runWatchLoop — backend dispatch + path filter", () => {
  function fakeBackend(): WatchBackend & {
    fire: (kind: "add" | "change" | "unlink", abs: string) => void;
    fireError: (err: Error) => void;
    started: boolean;
    stopped: boolean;
  } {
    let onEvent:
      | ((k: "add" | "change" | "unlink", p: string) => void)
      | undefined;
    let onError: ((err: Error) => void) | undefined;
    return {
      started: false,
      stopped: false,
      start(opts) {
        this.started = true;
        onEvent = opts.onEvent;
        onError = opts.onError;
      },
      async stop() {
        this.stopped = true;
      },
      fire(kind, abs) {
        if (onEvent !== undefined) onEvent(kind, abs);
      },
      fireError(err) {
        if (onError !== undefined) onError(err);
      },
    };
  }

  const exclude = new Set(["node_modules", ".git", "dist"]);

  it("invokes onChange with project-relative POSIX paths after debounce", async () => {
    const backend = fakeBackend();
    const calls: ReadonlySet<string>[] = [];
    const handle = runWatchLoop({
      root: "/tmp/proj",
      excludeDirNames: exclude,
      onChange: (paths) => {
        calls.push(paths);
      },
      debounceMs: 20,
      backend,
    });

    expect(backend.started).toBe(true);
    backend.fire("change", "/tmp/proj/src/a.ts");
    backend.fire("add", "/tmp/proj/src/b.tsx");

    await new Promise((r) => setTimeout(r, 60));
    expect(calls).toHaveLength(1);
    expect([...calls[0]!].sort()).toEqual(["src/a.ts", "src/b.tsx"]);

    await handle.stop();
    expect(backend.stopped).toBe(true);
  });

  it("follows files outside the include folders, which --files can index", async () => {
    const backend = fakeBackend();
    const calls: ReadonlySet<string>[] = [];
    const handle = runWatchLoop({
      root: "/tmp/proj",
      excludeDirNames: exclude,
      include: ["src/**/*.ts", "!src/gen/**"],
      onChange: (paths) => {
        calls.push(paths);
      },
      debounceMs: 20,
      backend,
    });

    backend.fire("change", "/tmp/proj/extra.ts");
    backend.fire("change", "/tmp/proj/extra.txt");

    await new Promise((r) => setTimeout(r, 60));
    expect(calls.map((paths) => [...paths])).toEqual([["extra.ts"]]);
    await handle.stop();
  });

  it("filters out unindexed extensions BEFORE debouncing", async () => {
    const backend = fakeBackend();
    const calls: ReadonlySet<string>[] = [];
    const handle = runWatchLoop({
      root: "/tmp/proj",
      excludeDirNames: exclude,
      onChange: (paths) => {
        calls.push(paths);
      },
      debounceMs: 20,
      backend,
    });

    backend.fire("change", "/tmp/proj/README.txt");
    backend.fire("change", "/tmp/proj/logo.png");
    backend.fire("add", "/tmp/proj/.codemap/codemap.db");

    await new Promise((r) => setTimeout(r, 60));
    expect(calls).toHaveLength(0);

    await handle.stop();
  });

  it("filters out paths inside excluded dirs", async () => {
    const backend = fakeBackend();
    const calls: ReadonlySet<string>[] = [];
    const handle = runWatchLoop({
      root: "/tmp/proj",
      excludeDirNames: exclude,
      onChange: (paths) => {
        calls.push(paths);
      },
      debounceMs: 20,
      backend,
    });

    backend.fire("change", "/tmp/proj/node_modules/lib/foo.ts");
    backend.fire("change", "/tmp/proj/dist/bundle.js");
    backend.fire("change", "/tmp/proj/src/real.ts");

    await new Promise((r) => setTimeout(r, 60));
    expect(calls).toHaveLength(1);
    expect([...calls[0]!]).toEqual(["src/real.ts"]);

    await handle.stop();
  });

  it("flushes pending on stop", async () => {
    const backend = fakeBackend();
    const calls: ReadonlySet<string>[] = [];
    const handle = runWatchLoop({
      root: "/tmp/proj",
      excludeDirNames: exclude,
      onChange: (paths) => {
        calls.push(paths);
      },
      debounceMs: 999_999,
      backend,
    });

    backend.fire("change", "/tmp/proj/src/a.ts");
    expect(calls).toHaveLength(0);

    await handle.stop();
    expect(calls).toHaveLength(1);
    expect([...calls[0]!]).toEqual(["src/a.ts"]);
  });

  it("dedups the same path within a burst", async () => {
    const backend = fakeBackend();
    const calls: ReadonlySet<string>[] = [];
    const handle = runWatchLoop({
      root: "/tmp/proj",
      excludeDirNames: exclude,
      onChange: (paths) => {
        calls.push(paths);
      },
      debounceMs: 20,
      backend,
    });

    backend.fire("add", "/tmp/proj/src/a.ts");
    backend.fire("change", "/tmp/proj/src/a.ts");
    backend.fire("change", "/tmp/proj/src/a.ts");

    await new Promise((r) => setTimeout(r, 60));
    expect(calls).toHaveLength(1);
    expect([...calls[0]!]).toEqual(["src/a.ts"]);

    await handle.stop();
  });

  it("leaves blocked reindex work pending when the drain times out", async () => {
    const backend = fakeBackend();
    const batch = Promise.withResolvers<void>();
    const handle = runWatchLoop({
      root: "/tmp/proj",
      excludeDirNames: exclude,
      onChange: () => batch.promise,
      debounceMs: 60_000,
      backend,
    });
    try {
      backend.fire("change", "/tmp/proj/src/a.ts");
      await drainWatchSync(20);
      expect(getWatchSyncState()).toEqual({
        pending_paths: 0,
        reindex_in_flight: true,
      });
      const drain = drainWatchSync();
      batch.resolve();
      await drain;
      expect(getWatchSyncState().reindex_in_flight).toBe(false);
    } finally {
      batch.resolve();
      await handle.stop();
    }
  });

  it("toggles isWatchActive on start + stop", async () => {
    _resetWatchStateForTests();
    expect(isWatchActive()).toBe(false);
    const backend = fakeBackend();
    const handle = runWatchLoop({
      root: "/tmp/proj",
      excludeDirNames: exclude,
      onChange: () => undefined,
      debounceMs: 20,
      backend,
    });
    expect(isWatchActive()).toBe(true);
    await handle.stop();
    expect(isWatchActive()).toBe(false);
  });

  it("isWatchActive stays false when stop() runs before onPrime resolves", async () => {
    _resetWatchStateForTests();
    const backend = fakeBackend();
    let resolvePrime: (() => void) | undefined;
    const primeGate = new Promise<void>((resolve) => {
      resolvePrime = resolve;
    });
    const handle = runWatchLoop({
      root: "/tmp/proj",
      excludeDirNames: exclude,
      onChange: () => undefined,
      debounceMs: 20,
      backend,
      onPrime: async () => {
        await primeGate;
      },
    });
    expect(isWatchActive()).toBe(false);
    const stopDone = handle.stop();
    resolvePrime!();
    await stopDone;
    expect(isWatchActive()).toBe(false);
  });

  it("isWatchActive stays false until onPrime resolves (CodeRabbit on #47)", async () => {
    _resetWatchStateForTests();
    const backend = fakeBackend();
    let releasePrime: (() => void) | undefined;
    const primeStarted = new Promise<void>((resolve) => {
      releasePrime = resolve;
    });
    const handle = runWatchLoop({
      root: "/tmp/proj",
      excludeDirNames: exclude,
      onChange: () => undefined,
      debounceMs: 20,
      backend,
      onPrime: async () => {
        await primeStarted;
      },
    });
    expect(backend.started).toBe(true);
    expect(isWatchActive()).toBe(false);
    expect(getWatchSyncState().reindex_in_flight).toBe(true);
    releasePrime!();
    await handle.ready;
    expect(isWatchActive()).toBe(true);
    expect(getWatchSyncState().reindex_in_flight).toBe(false);
    await handle.stop();
    expect(isWatchActive()).toBe(false);
  });

  describe("with a backend that needs time to get ready", () => {
    function start() {
      _resetWatchStateForTests();
      const looks: string[] = [];
      let onDisk = "before";
      let getReady: (() => void) | undefined;
      const whenReady = new Promise<void>((resolve) => {
        getReady = resolve;
      });
      const handle = runWatchLoop({
        root: "/tmp/proj",
        excludeDirNames: exclude,
        onChange: () => undefined,
        debounceMs: 20,
        backend: Object.assign(fakeBackend(), { whenReady: () => whenReady }),
        onPrime: async () => {
          const seen = onDisk;
          await Bun.sleep(2);
          expect(isWatchActive()).toBe(false);
          looks.push(seen);
        },
      });
      return {
        handle,
        looks,
        edit: () => (onDisk = "after"),
        getReady: getReady!,
      };
    }

    it("looks again for a change that was never reported, and is active only then", async () => {
      const { handle, looks, edit, getReady } = start();
      await handle.ready;
      expect(isWatchActive()).toBe(false);

      edit();
      getReady();
      while (!isWatchActive()) await Bun.sleep(1);

      expect(looks).toEqual(["before", "after"]);
      await handle.stop();
    });

    it("stops before it is ready", async () => {
      const { handle, looks, getReady } = start();
      await handle.stop();
      getReady();
      await Bun.sleep(5);

      expect(looks).toEqual(["before"]);
      expect(isWatchActive()).toBe(false);
    });
  });

  it("onError clears isWatchActive (backend dies)", async () => {
    _resetWatchStateForTests();
    const backend = fakeBackend();
    const handle = runWatchLoop({
      root: "/tmp/proj",
      excludeDirNames: exclude,
      onChange: () => undefined,
      debounceMs: 20,
      backend,
    });
    expect(isWatchActive()).toBe(true);
    backend.fireError(new Error("inotify watch limit reached"));
    expect(isWatchActive()).toBe(false);
    await handle.stop();
  });

  it("stop() awaits in-flight onChange (CodeRabbit on #47 — no fire-and-forget)", async () => {
    _resetWatchStateForTests();
    const backend = fakeBackend();
    let onChangeFinished = false;
    const handle = runWatchLoop({
      root: "/tmp/proj",
      excludeDirNames: exclude,
      onChange: async () => {
        await new Promise((r) => setTimeout(r, 50));
        onChangeFinished = true;
      },
      debounceMs: 10,
      backend,
    });
    backend.fire("change", "/tmp/proj/src/a.ts");
    await new Promise((r) => setTimeout(r, 25));
    expect(onChangeFinished).toBe(false);
    await handle.stop();
    expect(onChangeFinished).toBe(true);
  });

  it("stop() also drains the just-flushed batch from flushNow (no fire-and-forget)", async () => {
    _resetWatchStateForTests();
    const backend = fakeBackend();
    let onChangeFinished = false;
    const handle = runWatchLoop({
      root: "/tmp/proj",
      excludeDirNames: exclude,
      onChange: async () => {
        await new Promise((r) => setTimeout(r, 30));
        onChangeFinished = true;
      },
      debounceMs: 999_999,
      backend,
    });
    backend.fire("change", "/tmp/proj/src/a.ts");
    await handle.stop();
    expect(onChangeFinished).toBe(true);
  });

  it("reindex_in_flight stays true while chained batches wait on inFlight", async () => {
    _resetWatchStateForTests();
    const backend = fakeBackend();
    let releaseBatch1: (() => void) | undefined;
    const batch1Gate = new Promise<void>((resolve) => {
      releaseBatch1 = resolve;
    });
    let batchCount = 0;

    const handle = runWatchLoop({
      root: "/tmp/proj",
      excludeDirNames: exclude,
      onChange: async () => {
        batchCount++;
        if (batchCount === 1) {
          await batch1Gate;
        }
      },
      debounceMs: 10,
      backend,
    });

    backend.fire("change", "/tmp/proj/src/a.ts");
    await new Promise((r) => setTimeout(r, 25));
    expect(getWatchSyncState().reindex_in_flight).toBe(true);

    backend.fire("change", "/tmp/proj/src/b.ts");
    await new Promise((r) => setTimeout(r, 25));
    expect(getWatchSyncState().pending_paths).toBe(0);
    expect(getWatchSyncState().reindex_in_flight).toBe(true);

    releaseBatch1!();
    await new Promise((r) => setTimeout(r, 25));
    expect(getWatchSyncState().reindex_in_flight).toBe(false);

    await handle.stop();
  });

  it("treats unlink as a path requiring reindex (caller handles deletes)", async () => {
    const backend = fakeBackend();
    const calls: ReadonlySet<string>[] = [];
    const handle = runWatchLoop({
      root: "/tmp/proj",
      excludeDirNames: exclude,
      onChange: (paths) => {
        calls.push(paths);
      },
      debounceMs: 20,
      backend,
    });

    backend.fire("unlink", "/tmp/proj/src/gone.ts");
    await new Promise((r) => setTimeout(r, 60));
    expect(calls).toHaveLength(1);
    expect([...calls[0]!]).toEqual(["src/gone.ts"]);

    await handle.stop();
  });

  it("runs onChange batches one after another, never overlapping", async () => {
    _resetWatchStateForTests();
    const backend = fakeBackend();
    let active = 0;
    let maxActive = 0;
    let calls = 0;
    let releaseFirst: (() => void) | undefined;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const handle = runWatchLoop({
      root: "/tmp/proj",
      excludeDirNames: exclude,
      debounceMs: 10,
      backend,
      onChange: async () => {
        calls++;
        active++;
        maxActive = Math.max(maxActive, active);
        if (calls === 1) await firstGate;
        active--;
      },
    });
    backend.fire("change", "/tmp/proj/src/a.ts");
    await new Promise((r) => setTimeout(r, 25));
    backend.fire("change", "/tmp/proj/src/b.ts");
    await new Promise((r) => setTimeout(r, 25));
    expect(maxActive).toBe(1);
    releaseFirst!();
    await handle.stop();
    expect(maxActive).toBe(1);
  });

  it("clears the active flag at the start of stop(), before draining", async () => {
    _resetWatchStateForTests();
    const backend = fakeBackend();
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const handle = runWatchLoop({
      root: "/tmp/proj",
      excludeDirNames: exclude,
      debounceMs: 999_999,
      backend,
      onChange: async () => {
        await gate;
      },
    });
    expect(isWatchActive()).toBe(true);
    backend.fire("change", "/tmp/proj/src/a.ts");
    const stopping = handle.stop();
    expect(isWatchActive()).toBe(false);
    release!();
    await stopping;
  });

  it("distrusts a system that left out a marker for ten minutes, then checks the whole project", async () => {
    _resetWatchStateForTests();
    const root = mkdtempSync(join(tmpdir(), "codemap-lost-"));
    mkdirSync(join(root, ".codemap"));
    const batches: string[][] = [];
    let see: (path: string) => void = () => {};
    const handle = runWatchLoop({
      root,
      excludeDirNames: exclude,
      debounceMs: 10_000,
      backend: {
        start: ({ onSeen }) => void (see = onSeen),
        seesMarkers: () => true,
        stop: async () => {},
      },
      onChange: (paths) => void batches.push([...paths]),
    });
    const askAndSee = async (...numbers: number[]) => {
      const asked = catchUpWithDisk();
      for (const number of numbers) {
        see(join(root, ".codemap", `seen-${process.pid}-${number}`));
      }
      return asked;
    };
    const clock = spyOn(performance, "now");
    try {
      expect(await askAndSee(1, 1)).toBe(true);
      expect(await askAndSee()).toBe(false);
      expect(await askAndSee(2, 3)).toBe(true);
      expect(await askAndSee()).toBe(false);
      expect(await askAndSee(5)).toBe(false);
      expect(await askAndSee(6)).toBe(false);
      expect(getWatchSyncState().pending_paths).toBe(0);
      const later = performance.now() + 10 * 60_000;
      clock.mockImplementation(() => later);
      expect(await askAndSee(7)).toBe(true);
      expect(getWatchSyncState().pending_paths).toBe(1);
      expect(await askAndSee(8)).toBe(true);
    } finally {
      clock.mockRestore();
      await handle.stop();
      rmSync(root, { recursive: true, force: true });
    }
    expect(batches).toEqual([[""]]);
  });

  it("stops waiting for a minute once three markers in a row came late, then checks the whole project", async () => {
    _resetWatchStateForTests();
    const root = mkdtempSync(join(tmpdir(), "codemap-late-"));
    mkdirSync(join(root, ".codemap"));
    const batches: string[][] = [];
    let see: (path: string) => void = () => {};
    const handle = runWatchLoop({
      root,
      excludeDirNames: exclude,
      debounceMs: 10_000,
      backend: {
        start: ({ onSeen }) => void (see = onSeen),
        seesMarkers: () => true,
        stop: async () => {},
      },
      onChange: (paths) => void batches.push([...paths]),
    });
    const report = (number: number) =>
      see(join(root, ".codemap", `seen-${process.pid}-${number}`));
    const ask = async (onTime?: number) => {
      const start = Bun.nanoseconds();
      const asked = catchUpWithDisk();
      if (onTime !== undefined) report(onTime);
      const isCurrent = await asked;
      const waited = Bun.nanoseconds() - start > 200e6;
      return { isCurrent, waited };
    };
    const onTime = { isCurrent: true, waited: false };
    const late = { isCurrent: false, waited: true };
    const paused = { isCurrent: false, waited: false };
    const clock = spyOn(performance, "now");
    const skipAhead = (ms: number) => {
      const later = performance.now() + ms;
      clock.mockImplementation(() => later);
    };
    try {
      expect(await ask()).toEqual(late);
      expect(await ask()).toEqual(late);
      [1, 2].forEach(report);
      expect(await ask(3)).toEqual(onTime);

      for (const number of [4, 5, 6]) {
        expect(await ask()).toEqual(late);
        report(number);
      }
      expect(await ask()).toEqual(paused);
      skipAhead(59_000);
      expect(await ask()).toEqual(paused);

      skipAhead(2_000);
      expect(await ask()).toEqual(late);
      report(7);
      expect(await ask()).toEqual(paused);
      expect(getWatchSyncState().pending_paths).toBe(0);

      skipAhead(61_000);
      expect(await ask(8)).toEqual(onTime);
      expect(getWatchSyncState().pending_paths).toBe(1);
      expect(await ask()).toEqual(late);
      report(9);
      expect(await ask(10)).toEqual(onTime);
    } finally {
      clock.mockRestore();
      await handle.stop();
      rmSync(root, { recursive: true, force: true });
    }
    expect(batches).toEqual([[""]]);
  });

  it.each([true, false])(
    "catchUpWithDisk gives up on a backend that reports no marker (sees them: %p)",
    async (seesMarkers) => {
      _resetWatchStateForTests();
      const backend = Object.assign(fakeBackend(), {
        seesMarkers: () => seesMarkers,
      });
      const handle = runWatchLoop({
        root: "/tmp/proj",
        excludeDirNames: exclude,
        debounceMs: 10,
        backend,
        onChange: () => {},
      });
      try {
        expect(await catchUpWithDisk()).toBe(false);
      } finally {
        await handle.stop();
      }
    },
  );
});
