#!/usr/bin/env bun
/**
 * Star-route cache probe (#381): wall time and peak heap for the re-export pass.
 *
 * Two corpora:
 *
 * - `overlap` (default) materialises the corpus from the issue — two leaves
 *   that each export the same 4,000 names, 500 relays that each star both
 *   leaves, and a root that stars every relay. Every name in it is ambiguous,
 *   so the pass emits no chains and the peak isolates the route cache.
 * - `wide` keeps the route memory just above the cache ceiling with wide
 *   reaches and *non*-ambiguous names: leaves export disjoint names, each relay
 *   stars every leaf, and a root stars every relay. Every name has one binding,
 *   so the pass emits a chain per (barrel, name) and both a reworked reach scan
 *   and the retained tables show up in the timing.
 *
 * `wall_ms` is the re-export pass alone. Heap is reported twice and labelled by
 * what was measured: `uncollected_growth_mib` samples `heapUsed` at every walk
 * callback (garbage included), while `live_growth_mib` only samples right after
 * a forced collection, so it is a live-set bound and nothing else.
 *
 * Usage:
 *   bun scripts/star-route-cache-memory.ts [--shape overlap|wide]
 *     [--relays <n>] [--names <n>] [--leaves <n>] [--repeats <n>]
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

const SHAPES = ["overlap", "wide"] as const;
type Shape = (typeof SHAPES)[number];

/** Overlap corpus: the issue's ambiguous graph. */
const OVERLAP_RELAYS = 500;
const OVERLAP_NAMES = 4_000;
const OVERLAP_LEAVES = 2;
/**
 * Wide corpus: non-ambiguous names just past the retention ceiling. Each relay's
 * table is `leaves × names` branch references — wider than one barrel may hold —
 * and the whole graph is `(relays + 1) × leaves × names`.
 */
const WIDE_RELAYS = 4;
const WIDE_NAMES = 1_000;
const WIDE_LEAVES = 20;
/**
 * Sampling cadences, in walk callbacks. `process.memoryUsage()` and a forced
 * collection both cost far more than the work between them, so the peak is
 * sampled sparsely: often enough to see growth, rarely enough to leave the
 * measured pass dominating its own timing.
 */
const HEAP_SAMPLE_EVERY = 4_096;
const GC_SAMPLE_EVERY = 32_768;

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

function flag(name: string, fallback: number): number {
  const raw = argument(name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`--${name} expects a positive integer (got ${raw})`);
  }
  return value;
}

function shapeFlag(): Shape {
  const raw = argument("shape") ?? "overlap";
  const shape = SHAPES.find((candidate) => candidate === raw);
  if (!shape) {
    throw new Error(`--shape expects one of ${SHAPES.join(", ")} (got ${raw})`);
  }
  return shape;
}

const shape = shapeFlag();
const relays = flag("relays", shape === "wide" ? WIDE_RELAYS : OVERLAP_RELAYS);
const names = flag("names", shape === "wide" ? WIDE_NAMES : OVERLAP_NAMES);
const leaves = flag("leaves", shape === "wide" ? WIDE_LEAVES : OVERLAP_LEAVES);
const repeats = flag("repeats", 3);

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

const mib = (bytes: number) => Number((bytes / 1024 / 1024).toFixed(1));

/** Overlapping relays: every name reaches two branches, so all are ambiguous. */
function writeOverlapCorpus(): void {
  const leafSource = Array.from(
    { length: names },
    (_, index) => `export const n${index} = ${index};`,
  ).join("\n");
  for (let leaf = 0; leaf < leaves; leaf++) write(`leaf${leaf}.ts`, leafSource);
  const relaysSource = Array.from(
    { length: leaves },
    (_, leaf) => `export * from "./leaf${leaf}";`,
  );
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
}

/**
 * Wide reaches, unambiguous names: each leaf exports its own names, every relay
 * stars all leaves (so a relay's reach is `leaves + 1` files), and the root
 * stars every relay. Route memory is `(relays + 1) × leaves × names` branch
 * references, which is just past the ceiling, and every name has one binding.
 */
function writeWideCorpus(): void {
  for (let leaf = 0; leaf < leaves; leaf++) {
    write(
      `leaf${leaf}.ts`,
      Array.from(
        { length: names },
        (_, index) => `export const n${leaf}_${index} = ${index};`,
      ).join("\n"),
    );
  }
  const relaysSource = Array.from(
    { length: leaves },
    (_, leaf) => `export * from "./leaf${leaf}";`,
  ).join("\n");
  for (let relay = 0; relay < relays; relay++) {
    write(`relay${relay}.ts`, `${relaysSource}\n`);
  }
  write(
    "root.ts",
    `${Array.from(
      { length: relays },
      (_, relay) => `export * from "./relay${relay}";`,
    ).join("\n")}\n`,
  );
}

interface PassResult {
  chains: number;
  steps: number;
  wall_ms: number;
  /** Peak heap growth over sparse `heapUsed` samples (garbage included). */
  uncollected_growth_mib?: number;
  /** Sparse samples behind `uncollected_growth_mib`. */
  uncollected_samples?: number;
  /** Peak heap growth over post-collection samples only. */
  live_growth_mib?: number;
  /** Post-collection samples behind `live_growth_mib`. */
  live_samples?: number;
  retained_after_pass_mib: number;
  route_cache: StarRouteCacheStats | null;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[middle - 1] + sorted[middle]) / 2
    : sorted[middle];
}

try {
  writeFileSync(join(projectRoot, "package.json"), "{}");
  if (shape === "wide") writeWideCorpus();
  else writeOverlapCorpus();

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
    const measure = (gcSampleEvery: number): PassResult => {
      forceGc();
      const startHeap = heapUsed();
      let uncollectedPeak = startHeap;
      let uncollectedSamples = 0;
      let livePeak = startHeap;
      let liveSamples = 0;
      let steps = 0;
      let samples = 0;
      let stats: StarRouteCacheStats | undefined;
      const sampleLive = () => {
        forceGc();
        liveSamples++;
        const heap = heapUsed();
        if (heap > livePeak) livePeak = heap;
      };
      const started = performance.now();
      const chains = resolveReExportChains(
        db,
        (queuedSteps) => {
          steps += queuedSteps;
          samples++;
          if (gcSampleEvery > 0) {
            // Only a post-collection reading bounds the live set.
            if (samples % gcSampleEvery === 0) sampleLive();
            return;
          }
          if (samples % HEAP_SAMPLE_EVERY !== 0) return;
          uncollectedSamples++;
          const heap = heapUsed();
          if (heap > uncollectedPeak) uncollectedPeak = heap;
        },
        (reported) => {
          stats = reported;
        },
      );
      const wallMs = performance.now() - started;
      // The settled heap after the pass is always a live reading.
      sampleLive();
      return {
        chains: chains.length,
        steps,
        wall_ms: Number(wallMs.toFixed(1)),
        ...(gcSampleEvery > 0
          ? {
              live_growth_mib: mib(livePeak - startHeap),
              live_samples: liveSamples,
            }
          : {
              uncollected_growth_mib: mib(uncollectedPeak - startHeap),
              uncollected_samples: uncollectedSamples,
            }),
        retained_after_pass_mib: mib(heapUsed() - startHeap),
        route_cache: stats ?? null,
      };
    };

    const timed = Array.from({ length: repeats }, () => measure(0));
    const live = measure(GC_SAMPLE_EVERY);
    const wallTimes = timed.map((result) => result.wall_ms);

    console.log(
      JSON.stringify(
        {
          corpus: {
            shape,
            relays,
            leaves,
            names,
            files: relays + leaves + 1,
            route_branch_refs:
              shape === "wide" ? (relays + 1) * leaves * names : null,
            ambiguous: shape === "overlap" && leaves > 1,
          },
          wall_ms: { runs: wallTimes, median: median(wallTimes) },
          chains: timed[0].chains,
          steps: timed[0].steps,
          peak_memory: {
            uncollected_growth_mib: timed.map(
              (result) => result.uncollected_growth_mib,
            ),
            uncollected_samples: timed.map(
              (result) => result.uncollected_samples,
            ),
            live_growth_mib: live.live_growth_mib,
            live_samples: live.live_samples,
            retained_after_pass_mib: live.retained_after_pass_mib,
          },
          route_cache: timed[0].route_cache,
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
