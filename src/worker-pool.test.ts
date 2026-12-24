import { describe, expect, spyOn, test } from "bun:test";
import { join } from "node:path";

import { isolatedMinimalFixture } from "./test-helpers/minimal-fixture";
import { installCodemapTestTeardown } from "./test-helpers/runtime-reset";

installCodemapTestTeardown();

import { resolveCodemapConfig } from "./config";
import { globSync } from "./glob-sync";
import { initCodemap } from "./runtime";
import {
  ParseWorkers,
  parseFilesParallel,
  parseParseWorkerCountOverride,
  parseWorkerRecycleEvery,
} from "./worker-pool";

const repoRoot = join(import.meta.dir, "..");
const minimalRoot = isolatedMinimalFixture();
const WORKER_POOL_FILES_PER_WORKER = 25;

describe("parseParseWorkerCountOverride", () => {
  test("accepts valid decimal integers", () => {
    expect(parseParseWorkerCountOverride("2")).toBe(2);
    expect(parseParseWorkerCountOverride("32")).toBe(32);
    expect(parseParseWorkerCountOverride("999")).toBe(32);
  });

  test("rejects malformed or non-positive values", () => {
    expect(parseParseWorkerCountOverride("2abc")).toBeNull();
    expect(parseParseWorkerCountOverride("1.5")).toBeNull();
    expect(parseParseWorkerCountOverride("0")).toBeNull();
    expect(parseParseWorkerCountOverride("-1")).toBeNull();
    expect(parseParseWorkerCountOverride(" 2")).toBeNull();
  });

  test("treats unset or empty as no override", () => {
    expect(parseParseWorkerCountOverride(undefined)).toBeNull();
    expect(parseParseWorkerCountOverride("")).toBeNull();
  });
});

describe("parseWorkerRecycleEvery", () => {
  test("defaults when unset", () => {
    expect(parseWorkerRecycleEvery(undefined)).toBe(250);
  });

  test("accepts positive integers", () => {
    expect(parseWorkerRecycleEvery("100")).toBe(100);
  });
});

describe("parseFilesParallel", () => {
  test("resolves immediately for an empty file list", async () => {
    await expect(parseFilesParallel([])).resolves.toEqual([]);
  });

  test("returns parsed results via the worker pool path", async () => {
    initCodemap(resolveCodemapConfig(minimalRoot, undefined));
    const files = globSync(["**/*.ts", "**/*.tsx", "**/*.css"], minimalRoot);
    expect(files.length).toBeGreaterThan(WORKER_POOL_FILES_PER_WORKER);

    const results = await parseFilesParallel(files);
    expect(results.length).toBe(files.length);
  });

  test("a handful of files parses in-process to the same results as in workers", async () => {
    initCodemap(resolveCodemapConfig(minimalRoot, undefined));
    const files = globSync(["**/*.ts", "**/*.tsx"], minimalRoot)
      .sort()
      .slice(0, 3);
    const workers = new ParseWorkers();
    try {
      const inWorkers = await parseFilesParallel(files, undefined, workers);
      const inProcess = await parseFilesParallel(files);
      expect(inProcess.map(({ relPath }) => relPath)).toEqual(
        inWorkers.map(({ relPath }) => relPath),
      );
    } finally {
      workers.dispose();
    }
  });

  test("calls that share workers wait for each other", async () => {
    initCodemap(resolveCodemapConfig(minimalRoot, undefined));
    const files = globSync(["**/*.ts", "**/*.tsx"], minimalRoot).sort();
    expect(files.length).toBeGreaterThan(WORKER_POOL_FILES_PER_WORKER);
    const reversed = [...files].reverse();
    const workers = new ParseWorkers();
    try {
      const results = await Promise.all(
        [files, reversed, files].map((paths) =>
          parseFilesParallel(paths, undefined, workers),
        ),
      );
      expect(
        results.map((parsed) => parsed.map(({ relPath }) => relPath)),
      ).toEqual([files, reversed, files]);
    } finally {
      workers.dispose();
    }
  });

  test("disposing the workers fails every call that waits for them", async () => {
    initCodemap(resolveCodemapConfig(minimalRoot, undefined));
    const files = globSync(["**/*.ts", "**/*.tsx"], minimalRoot);
    expect(files.length).toBeGreaterThan(WORKER_POOL_FILES_PER_WORKER);
    const workers = new ParseWorkers();
    const parse = (paths = files) =>
      parseFilesParallel(paths, undefined, workers).then(
        () => "parsed",
        (error: Error) => error.message,
      );
    const stopped = expect.stringContaining("workers were stopped");

    const running = parse();
    const queued = parse();
    await Bun.sleep(1);
    workers.dispose();
    expect(await Promise.all([running, queued])).toEqual([stopped, stopped]);
    expect(await parse()).toEqual(stopped);
    expect(await parse(files.slice(0, 1))).toEqual(stopped);
  });

  test("a longer call in the process itself pauses, so that disposing stops it", async () => {
    initCodemap(resolveCodemapConfig(minimalRoot, undefined));
    const files = globSync(["**/*.ts"], minimalRoot).slice(0, 5);
    let now = 0;
    const clock = spyOn(performance, "now").mockImplementation(
      () => (now += 1_000),
    );
    try {
      const workers = new ParseWorkers(1);
      const parsing = parseFilesParallel(files, undefined, workers);
      workers.dispose();
      await expect(parsing).rejects.toThrow("workers were stopped");
    } finally {
      clock.mockRestore();
    }
  });

  test("short calls that share workers pause together", async () => {
    initCodemap(resolveCodemapConfig(minimalRoot, undefined));
    const files = globSync(["**/*.ts"], minimalRoot).slice(0, 5);
    let now = 0;
    const clock = spyOn(performance, "now").mockImplementation(
      () => (now += 30),
    );
    try {
      const workers = new ParseWorkers(1);
      let hadTurn = false;
      setImmediate(() => (hadTurn = true));
      for (const file of files) {
        await parseFilesParallel([file], undefined, workers);
      }
      expect(hadTurn).toBe(true);
    } finally {
      clock.mockRestore();
    }
  });

  test("subprocess exits promptly after worker-pool parse (no orphaned timers)", async () => {
    const files = globSync(["**/*.ts", "**/*.tsx", "**/*.css"], minimalRoot);
    expect(files.length).toBeGreaterThan(WORKER_POOL_FILES_PER_WORKER);

    const script = `
import { resolveCodemapConfig } from "./src/config.ts";
import { globSync } from "./src/glob-sync.ts";
import { initCodemap } from "./src/runtime.ts";
import { parseFilesParallel } from "./src/worker-pool.ts";

const filesPerWorker = ${WORKER_POOL_FILES_PER_WORKER};
const root = ${JSON.stringify(minimalRoot)};
initCodemap(resolveCodemapConfig(root, undefined));
const files = globSync(["**/*.ts", "**/*.tsx", "**/*.css"], root);
if (files.length <= filesPerWorker) {
  throw new Error("fixture too small for worker-pool path");
}
await parseFilesParallel(files);
`;

    const proc = Bun.spawn([process.execPath, "-e", script], {
      cwd: repoRoot,
      stdout: "ignore",
      stderr: "pipe",
    });
    const hangMs = 6_000;
    const exitOrHang = await Promise.race([
      proc.exited.then((code) => ({ kind: "exit" as const, code })),
      Bun.sleep(hangMs).then(async () => {
        proc.kill();
        await proc.exited;
        return { kind: "hang" as const };
      }),
    ]);
    const stderr = await new Response(proc.stderr).text();

    expect(exitOrHang.kind).toBe("exit");
    if (exitOrHang.kind === "exit") {
      expect(exitOrHang.code).toBe(0);
    }
    expect(stderr).toBe("");
  }, 8_000);
});
