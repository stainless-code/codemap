import { describe, expect, it } from "bun:test";

import { DEFAULT_MIN_CLONE_TOKENS } from "../constants";
import {
  buildLcpArray,
  buildSuffixArray,
  detectClones,
} from "./clone-detection";
import type { CloneStream } from "./clone-detection";

/** Reference implementation: sort suffixes by direct comparison. */
function bruteSuffixArray(symbols: readonly number[]): number[] {
  return symbols
    .map((_, index) => index)
    .sort((a, b) => {
      let i = a;
      let j = b;
      while (i < symbols.length && j < symbols.length) {
        const diff = symbols[i]! - symbols[j]!;
        if (diff !== 0) return diff;
        i++;
        j++;
      }
      return symbols.length - i - (symbols.length - j);
    });
}

/** Deterministic pseudo-random integers — no fixture drift, no flaky seeds. */
function pseudoRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function stream(filePath: string, tokens: string[]): CloneStream {
  return { filePath, tokens, lines: tokens.map((_, index) => index + 1) };
}

describe("buildSuffixArray", () => {
  it("matches the reference sort for edge cases", () => {
    expect([...buildSuffixArray(new Int32Array([]))]).toEqual([]);
    for (const symbols of [
      [0],
      [1, 0],
      [0, 0, 0],
      [2, 1, 2, 1, 2],
      [5, 4, 3, 2, 1, 0],
    ]) {
      expect([...buildSuffixArray(Int32Array.from(symbols))]).toEqual(
        bruteSuffixArray(symbols),
      );
    }
  });

  it("matches the reference sort for pseudo-random symbol arrays", () => {
    const random = pseudoRandom(20260601);
    for (let round = 0; round < 40; round++) {
      const length = 1 + Math.floor(random() * 40);
      const alphabet = 1 + Math.floor(random() * 4);
      const symbols = Array.from({ length }, () =>
        Math.floor(random() * alphabet),
      );
      expect([...buildSuffixArray(Int32Array.from(symbols))]).toEqual(
        bruteSuffixArray(symbols),
      );
    }
  });

  it("produces a Kasai LCP array consistent with direct comparison", () => {
    const random = pseudoRandom(424242);
    for (let round = 0; round < 20; round++) {
      const length = 2 + Math.floor(random() * 30);
      const symbols = Array.from({ length }, () => Math.floor(random() * 3));
      const combined = Int32Array.from(symbols);
      const sa = buildSuffixArray(combined);
      const lcp = buildLcpArray(combined, sa);
      expect(lcp[0]).toBe(0);
      for (let i = 1; i < length; i++) {
        let common = 0;
        const a = sa[i - 1]!;
        const b = sa[i]!;
        while (
          a + common < length &&
          b + common < length &&
          symbols[a + common] === symbols[b + common]
        ) {
          common++;
        }
        expect(lcp[i]).toBe(common);
      }
    }
  });
});

describe("detectClones", () => {
  const block = Array.from({ length: 6 }, (_, index) => `t${index}`);

  it("counts code tokens only for minTokens, tokenLength and line numbers (#420 r2)", () => {
    // Shared full run is ["f:a","t0","t1","/"] (4 tokens); code run is
    // ["t0","t1"] (2 tokens). Full-length counting would keep it at
    // minTokens 3 and report length 4 starting at the f: marker.
    const shared = ["f:a", "t0", "t1", "/"];
    const a = stream("a.ts", ["prefix", ...shared, "suffix"]);
    const b = stream("b.ts", ["other", ...shared, "end"]);
    expect(detectClones([a, b], { minTokens: 3 })).toEqual([]);
    const groups = detectClones([a, b], { minTokens: 2 });
    expect(groups).toHaveLength(1);
    expect(groups[0]!.tokenLength).toBe(2);
    expect(groups[0]!.instances).toEqual([
      {
        filePath: "a.ts",
        lineStart: 3,
        lineEnd: 4,
        tokenStart: 2,
        tokenLength: 2,
      },
      {
        filePath: "b.ts",
        lineStart: 3,
        lineEnd: 4,
        tokenStart: 2,
        tokenLength: 2,
      },
    ]);
  });

  it("does not let hole markers count toward minTokens (#420 r2)", () => {
    const shared = ["hole", "t0", "hole", "t1", "hole"];
    const a = stream("a.ts", ["x", ...shared, "y"]);
    const b = stream("b.ts", ["p", ...shared, "q"]);
    expect(detectClones([a, b], { minTokens: 3 })).toEqual([]);
    const groups = detectClones([a, b], { minTokens: 2 });
    expect(groups).toHaveLength(1);
    expect(groups[0]!.tokenLength).toBe(2);
  });

  it("groups a run repeated across files and inside larger functions", () => {
    const groups = detectClones(
      [
        stream("a.ts", [...block, "a-tail"]),
        stream("b.ts", ["b-prefix", ...block, "b-tail"]),
        stream("c.ts", ["c-1", "c-2", ...block, "c-3"]),
      ],
      { minTokens: 6 },
    );
    expect(groups).toHaveLength(1);
    expect(groups[0]!.tokenLength).toBe(6);
    expect(groups[0]!.mode).toBe("strict");
    expect(groups[0]!.instances).toEqual([
      {
        filePath: "a.ts",
        lineStart: 1,
        lineEnd: 6,
        tokenStart: 0,
        tokenLength: 6,
      },
      {
        filePath: "b.ts",
        lineStart: 2,
        lineEnd: 7,
        tokenStart: 1,
        tokenLength: 6,
      },
      {
        filePath: "c.ts",
        lineStart: 3,
        lineEnd: 8,
        tokenStart: 2,
        tokenLength: 6,
      },
    ]);
  });

  it("drops spans shorter than the token threshold", () => {
    const short = block.slice(0, 5);
    const groups = detectClones(
      [stream("a.ts", short), stream("b.ts", [...short, "x"])],
      { minTokens: 6 },
    );
    expect(groups).toEqual([]);
  });

  it("defaults to the documented threshold", () => {
    const long = Array.from(
      { length: DEFAULT_MIN_CLONE_TOKENS - 1 },
      (_, index) => `t${index}`,
    );
    expect(
      detectClones([stream("a.ts", long), stream("b.ts", [...long])]),
    ).toEqual([]);
    const atThreshold = [...long, "t-last"];
    expect(
      detectClones([
        stream("a.ts", atThreshold),
        stream("b.ts", ["prefix", ...atThreshold]),
      ]),
    ).toHaveLength(1);
  });

  it("stops a run at the file boundary instead of reading into the next file", () => {
    // `a.ts` ends after two tokens, so the shared run is 2 tokens even though
    // `b.ts` continues with the same third token as the file that follows.
    const groups = detectClones(
      [stream("a.ts", ["x", "y"]), stream("b.ts", ["x", "y", "z"])],
      { minTokens: 2 },
    );
    expect(groups).toHaveLength(1);
    expect(groups[0]!.tokenLength).toBe(2);
    expect(groups[0]!.instances.map((i) => i.filePath)).toEqual([
      "a.ts",
      "b.ts",
    ]);
  });

  it("reports a longer run when copies continue past the first divergence", () => {
    const short = ["s0", "s1", "s2", "s3"];
    const longer = [...short, "s4", "s5"];
    const groups = detectClones(
      [
        stream("a.ts", [...longer, "a"]),
        stream("b.ts", [...longer, "b"]),
        stream("c.ts", [...short, "c"]),
      ],
      { minTokens: 4 },
    );
    expect(groups.map((g) => g.tokenLength)).toEqual([6, 4]);
    expect(groups.map((g) => g.instances.length)).toEqual([2, 3]);
  });

  it("is deterministic across runs and stream order", () => {
    const streams = [
      stream("z.ts", [...block, "z"]),
      stream("a.ts", ["a", ...block]),
      stream("m.ts", [...block, ...block]),
    ];
    const first = detectClones(streams, { minTokens: 6 });
    expect(detectClones(streams, { minTokens: 6 })).toEqual(first);
    expect(detectClones([...streams].reverse(), { minTokens: 6 })).toEqual(
      first,
    );
  });

  it("returns nothing for empty or threshold-less input", () => {
    expect(detectClones([])).toEqual([]);
    expect(detectClones([stream("a.ts", block)], { minTokens: 0 })).toEqual([]);
  });

  it("rejects unimplemented modes instead of mislabelling strict results", () => {
    // Streams are always strict-normalised; a caller asking for renamed or
    // loose must get an error, not strict groups wearing another label.
    expect(() =>
      detectClones([stream("a.ts", block), stream("b.ts", [...block])], {
        mode: "renamed",
      }),
    ).toThrow(TypeError);
    expect(() =>
      detectClones([stream("a.ts", block), stream("b.ts", [...block])], {
        mode: "loose",
      }),
    ).toThrow(/strict/);
  });

  it("covers every repeated run of at least minTokens (completeness)", () => {
    const random = pseudoRandom(7);
    for (let round = 0; round < 25; round++) {
      const streamCount = 2 + Math.floor(random() * 2);
      const streams = Array.from({ length: streamCount }, (_, index) =>
        stream(
          `f${index}.ts`,
          Array.from(
            { length: 8 + Math.floor(random() * 12) },
            () => `t${Math.floor(random() * 5)}`,
          ),
        ),
      );
      const minTokens = 3;
      const groups = detectClones(streams, { minTokens });

      for (const group of groups) {
        expect(group.tokenLength).toBeGreaterThanOrEqual(minTokens);
        expect(group.instances.length).toBeGreaterThanOrEqual(2);
        const reference = streams.find(
          (s) => s.filePath === group.instances[0]!.filePath,
        )!;
        const expected = reference.tokens.slice(
          group.instances[0]!.tokenStart,
          group.instances[0]!.tokenStart + group.tokenLength,
        );
        for (const instance of group.instances) {
          const actual = streams
            .find((s) => s.filePath === instance.filePath)!
            .tokens.slice(
              instance.tokenStart,
              instance.tokenStart + group.tokenLength,
            );
          expect(actual).toEqual(expected);
        }
      }

      // Every matching pair of positions is covered by some instance pair.
      for (let a = 0; a < streams.length; a++) {
        for (let b = a; b < streams.length; b++) {
          const left = streams[a]!;
          const right = streams[b]!;
          for (let i = 0; i < left.tokens.length; i++) {
            for (let j = b === a ? i + 1 : 0; j < right.tokens.length; j++) {
              let run = 0;
              while (
                i + run < left.tokens.length &&
                j + run < right.tokens.length &&
                left.tokens[i + run] === right.tokens[j + run]
              ) {
                run++;
              }
              if (run < minTokens) continue;
              const covered = groups.some(
                (group) =>
                  group.instances.some(
                    (instance) =>
                      instance.filePath === left.filePath &&
                      i >= instance.tokenStart &&
                      i < instance.tokenStart + group.tokenLength,
                  ) &&
                  group.instances.some(
                    (instance) =>
                      instance.filePath === right.filePath &&
                      j >= instance.tokenStart &&
                      j < instance.tokenStart + group.tokenLength,
                  ),
              );
              expect({ round, a, b, i, j, covered }).toEqual({
                round,
                a,
                b,
                i,
                j,
                covered: true,
              });
            }
          }
        }
      }
    }
  });
});
