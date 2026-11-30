#!/usr/bin/env bun
/**
 * Star-route cache memory probe (#381).
 *
 * Materialises the overlapping star-barrel corpus from the issue — two leaves
 * that each export the same 4,000 names, 500 relays that each star both
 * leaves, and a root that stars every relay — then measures the peak heap the
 * re-export pass holds while resolving it. Every name in that corpus is
 * ambiguous, so the pass emits no chains and the peak isolates the route cache.
 *
 * Peak `heapUsed` is sampled from the walk callback (once per resolved name),
 * not measured from wall-clock time, so the number is a memory bound rather
 * than a timing assertion.
 *
 * Usage: bun scripts/star-route-cache-memory.ts [--relays <n>] [--names <n>]
 */
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { StarRouteCacheStats } from "../src/application/bindings-engine";
import { resolveReExportChains } from "../src/application/bindings-engine";
import { runCodemapIndex } from "../src/application/run-index";
import { resolveCodemapConfig } from "../src/config";
import { closeDb, openDb } from "../src/db";
import { configureResolver } from "../src/resolver";
import { initCodemap } from "../src/runtime";

const DEFAULT_RELAYS = 500;
const DEFAULT_NAMES = 4_000;
const LEAVES = 2;
/** Forced-collection cadence for the second pass (walk callbacks, not time). */
const GC_SAMPLE_EVERY = 65_536;

function flag(name: string, fallback: number): number {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return fallback;
  const raw = process.argv[index + 1];
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`--${name} expects a positive integer (got ${raw})`);
  }
  return value;
}

const relays = flag("relays", DEFAULT_RELAYS);
const names = flag("names", DEFAULT_NAMES);

const projectRoot = realpathSync(mkdtempSync(join(tmpdir(), "star-routes-")));

function write(relPath: string, content: string): void {
  const absPath = join(projectRoot, relPath);
  mkdirSync(dirname(absPath), { recursive: true });
  writeFileSync(absPath, content);
}

function forceGc(): void {
  const gc = (globalThis as { Bun?: { gc?: (force: boolean) => void } }).Bun
    ?.gc;
  gc?.(true);
}

const heapUsed = () => process.memoryUsage().heapUsed;

try {
  writeFileSync(join(projectRoot, "package.json"), "{}");
  const leafSource = Array.from(
    { length: names },
    (_, index) => `export const n${index} = ${index};`,
  ).join("\n");
  for (let leaf = 0; leaf < LEAVES; leaf++) {
    write(`leaf${leaf}.ts`, `${leafSource}\n`);
  }
  // Overlapping relays: every relay stars the same two leaves, and both leaves
  // export the same names, so each relay routes every name to two branches and
  // every name resolves as ambiguous.
  const relaysSource = ['export * from "./leaf0";', 'export * from "./leaf1";'];
  for (let relay = 0; relay < relays; relay++) {
    write(`relay${relay}.ts`, `${relaysSource.join("\n")}\n`);
  }
  write(
    "root.ts",
    `${Array.from(
      { length: relays },
      (_, relay) => `export * from "./relay${relay}";`,
    ).join("\n")}\n`,
  );

  initCodemap(resolveCodemapConfig(projectRoot, {}));
  configureResolver(projectRoot, null);

  const indexDb = openDb();
  try {
    await runCodemapIndex(indexDb, { mode: "full", quiet: true });
  } finally {
    closeDb(indexDb);
  }

  const db = openDb();
  try {
    // Two passes over the same corpus: one samples raw `heapUsed` (includes
    // garbage the allocator has not collected yet), one forces a collection
    // every `GC_SAMPLE_EVERY` samples so the peak reflects the live set the
    // pass actually retains.
    const measure = (gcSampleEvery: number) => {
      forceGc();
      const startHeap = heapUsed();
      let peakHeap = startHeap;
      let steps = 0;
      let samples = 0;
      let stats: StarRouteCacheStats | undefined;
      const chains = resolveReExportChains(
        db,
        (queuedSteps) => {
          steps += queuedSteps;
          samples++;
          if (gcSampleEvery > 0 && samples % gcSampleEvery === 0) forceGc();
          const heap = heapUsed();
          if (heap > peakHeap) peakHeap = heap;
        },
        (reported) => {
          stats = reported;
        },
      );
      forceGc();
      return {
        chains: chains.length,
        steps,
        peak_growth_mib: Number(
          ((peakHeap - startHeap) / 1024 / 1024).toFixed(1),
        ),
        retained_after_pass_mib: Number(
          ((heapUsed() - startHeap) / 1024 / 1024).toFixed(1),
        ),
        route_cache: stats ?? null,
      };
    };

    console.log(
      JSON.stringify(
        {
          corpus: { relays, names, leaves: LEAVES, files: relays + LEAVES + 1 },
          raw_pass: measure(0),
          gc_sampled_pass: measure(GC_SAMPLE_EVERY),
        },
        null,
        2,
      ),
    );
  } finally {
    closeDb(db);
  }
} finally {
  rmSync(projectRoot, { recursive: true, force: true });
}
