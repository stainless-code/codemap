import { describe, expect, it } from "bun:test";

import { DEFAULT_MIN_CLONE_TOKENS } from "../constants";
import { extractFileData } from "../parser";
import {
  buildLcpArray,
  buildSuffixArray,
  detectClones,
  projectCloneToken,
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

/** A real token stream, straight from the extractor — no hand-written drift. */
function streamFrom(source: string, filePath: string): CloneStream {
  const tokens = extractFileData(filePath, source, filePath, {
    collectCloneTokens: true,
  }).cloneTokens!;
  return { filePath, tokens: tokens.tokens, lines: tokens.lines };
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

  it("rejects unknown modes with a clear error", () => {
    expect(() =>
      detectClones([stream("a.ts", block), stream("b.ts", [...block])], {
        mode: "bogus" as "renamed",
      }),
    ).toThrow(/mode/);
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

describe("detectClones with renamed/loose modes", () => {
  const plus = (left: string, right: string, prefix: string): string[] => [
    prefix,
    "bin:+",
    `id:${left}`,
    "/",
    `id:${right}`,
    "/",
    "/",
  ];
  const logCall = (value: string, prefix = "p"): string[] => [
    prefix,
    "call",
    "member",
    "id:console",
    "/",
    "id:log",
    "/",
    "/",
    `lit:s:${value}`,
    "/",
    "/",
  ];

  it("groups renamed copies in renamed mode but not in strict", () => {
    const streams = [
      stream("a.ts", plus("a", "b", "a-pre")),
      stream("b.ts", plus("x", "y", "b-pre")),
    ];
    expect(detectClones(streams, { minTokens: 3, mode: "strict" })).toEqual([]);
    const groups = detectClones(streams, { minTokens: 3, mode: "renamed" });
    expect(groups).toHaveLength(1);
    expect(groups[0]!.mode).toBe("renamed");
    expect(groups[0]!.tokenLength).toBe(3);
    expect(groups[0]!.instances.map((i) => i.filePath)).toEqual([
      "a.ts",
      "b.ts",
    ]);
  });

  it("groups literal-changed copies in loose mode but not in renamed", () => {
    const streams = [
      stream("a.ts", [...logCall("hi", "a-pre"), "a-post"]),
      stream("b.ts", [...logCall("bye", "b-pre"), "b-post"]),
    ];
    expect(detectClones(streams, { minTokens: 5, mode: "renamed" })).toEqual(
      [],
    );
    const groups = detectClones(streams, { minTokens: 5, mode: "loose" });
    expect(groups).toHaveLength(1);
    expect(groups[0]!.mode).toBe("loose");
    expect(groups[0]!.tokenLength).toBe(5);
  });

  it("keeps literal kinds in loose mode (string never matches number)", () => {
    const numberPair = [
      "b-pre",
      "call",
      "member",
      "id:console",
      "/",
      "id:log",
      "/",
      "/",
      "lit:n:42",
      "/",
      "/",
      "b-post",
    ];
    const groups = detectClones(
      [
        stream("a.ts", [...logCall("hi", "a-pre"), "a-post"]),
        stream("b.ts", numberPair),
      ],
      { minTokens: 5, mode: "loose" },
    );
    expect(groups).toEqual([]);
  });

  it("requires a one-to-one name mapping (a + b matches x + y, not x + x)", () => {
    const matching = detectClones(
      [
        stream("a.ts", plus("a", "b", "a-pre")),
        stream("b.ts", plus("x", "y", "b-pre")),
      ],
      { minTokens: 3, mode: "renamed" },
    );
    expect(matching).toHaveLength(1);

    const falseRename = detectClones(
      [
        stream("a.ts", plus("a", "b", "a-pre")),
        stream("b.ts", plus("x", "x", "b-pre")),
      ],
      { minTokens: 3, mode: "renamed" },
    );
    expect(falseRename).toEqual([]);
  });

  it("requires the one-to-one mapping in both file orders", () => {
    const collapsed = [
      stream("a.ts", plus("x", "x", "a-pre")),
      stream("b.ts", plus("a", "b", "b-pre")),
    ];
    expect(detectClones(collapsed, { minTokens: 3, mode: "renamed" })).toEqual(
      [],
    );
  });

  it("applies the one-to-one rule over a longer span and drops the odd instance", () => {
    const total = (
      total: string,
      price: string,
      qty: string,
      tax: string,
      prefix: string,
    ): string[] => [
      prefix,
      "var:const",
      `id:${total}`,
      "/",
      "assign:=",
      "bin:*",
      `id:${price}`,
      "/",
      `id:${qty}`,
      "/",
      "/",
      "bin:+",
      `id:${tax}`,
      "/",
      "/",
      "/",
    ];
    const groups = detectClones(
      [
        stream("a.ts", total("total", "price", "qty", "tax", "a-pre")),
        stream("b.ts", total("sum", "cost", "count", "fee", "b-pre")),
        stream("c.ts", total("sum", "cost", "cost", "fee", "c-pre")),
      ],
      { minTokens: 8, mode: "renamed" },
    );
    expect(groups).toHaveLength(1);
    expect(groups[0]!.instances.map((i) => i.filePath)).toEqual([
      "a.ts",
      "b.ts",
    ]);
  });

  it("splits a projected run into one group per rename pattern", () => {
    const groups = detectClones(
      [
        stream("a.ts", plus("a", "b", "a-pre")),
        stream("b.ts", plus("x", "y", "b-pre")),
        stream("c.ts", plus("p", "p", "c-pre")),
        stream("d.ts", plus("q", "q", "d-pre")),
      ],
      { minTokens: 3, mode: "renamed" },
    );
    expect(groups).toHaveLength(2);
    expect(
      groups.map((g) => g.instances.map((i) => i.filePath).join(",")),
    ).toEqual(["a.ts,b.ts", "c.ts,d.ts"]);
  });

  it("never groups different operators in any mode", () => {
    const streams = [
      stream("a.ts", plus("a", "b", "a-pre")),
      stream("b.ts", ["b-pre", "bin:-", "id:a", "/", "id:b", "/", "/"]),
    ];
    for (const mode of ["strict", "renamed", "loose"] as const) {
      expect(detectClones(streams, { minTokens: 3, mode })).toEqual([]);
    }
  });

  it("never groups different tree shapes in any mode", () => {
    const nested = [
      "s1-pre",
      "call",
      "id:f",
      "/",
      "call",
      "id:g",
      "/",
      "id:x",
      "/",
      "/",
      "id:y",
      "/",
      "/",
      "/",
      "s1-post",
    ];
    const wide = [
      "s2-pre",
      "call",
      "id:f",
      "/",
      "call",
      "id:g",
      "/",
      "id:x",
      "/",
      "id:y",
      "/",
      "/",
      "/",
      "/",
      "s2-post",
    ];
    const streams = [stream("a.ts", nested), stream("b.ts", wide)];
    for (const mode of ["strict", "renamed", "loose"] as const) {
      expect(detectClones(streams, { minTokens: 6, mode })).toEqual([]);
    }
  });

  it("groups identical streams in every mode", () => {
    const streams = [
      stream("a.ts", plus("a", "b", "a-pre")),
      stream("b.ts", plus("a", "b", "b-pre")),
    ];
    for (const mode of ["strict", "renamed", "loose"] as const) {
      const groups = detectClones(streams, { minTokens: 3, mode });
      expect(groups).toHaveLength(1);
      expect(groups[0]!.mode).toBe(mode);
    }
  });

  it("applies the instance limit to groups after splitting (101 → 50 + 51)", () => {
    // One projected run of 101 occurrences, two rename patterns: 50 of
    // `a + b`, 51 of `p + p`. Limiting before the split drops everything;
    // after it both groups fit under the default 100.
    const blocks = [
      ...Array.from({ length: 50 }, () => ({ a: "a", b: "b" })),
      ...Array.from({ length: 51 }, () => ({ a: "p", b: "p" })),
    ];
    const tokens: string[] = [];
    blocks.forEach(({ a, b }, index) => {
      tokens.push(
        `f:sep${index}`,
        "bin:+",
        `id:${a}`,
        "/",
        `id:${b}`,
        "/",
        "/",
      );
    });
    tokens.push("f:sepend");
    const groups = detectClones([stream("a.ts", tokens)], {
      minTokens: 3,
      mode: "renamed",
    });
    expect(groups.map((g) => g.instances.length)).toEqual([51, 50]);
  });

  it("sorts groups after splitting, before the group cap", () => {
    // The 4-instance run (split 2 + 2) would win on pre-split count; the
    // 3-instance run must come first once the split groups are ordered.
    const separated = (
      tag: string,
      blocks: { op: string; a: string; b: string }[],
    ): string[] => {
      const tokens: string[] = [];
      blocks.forEach(({ op, a, b }, index) => {
        tokens.push(
          `f:${tag}${index}`,
          op,
          `id:${a}`,
          "/",
          `id:${b}`,
          "/",
          "/",
        );
      });
      tokens.push(`f:${tag}end`);
      return tokens;
    };
    const groups = detectClones(
      [
        stream(
          "a.ts",
          separated("a", [
            { op: "bin:+", a: "a", b: "b" },
            { op: "bin:+", a: "a", b: "b" },
            { op: "bin:+", a: "p", b: "p" },
            { op: "bin:+", a: "p", b: "p" },
          ]),
        ),
        stream(
          "b.ts",
          separated("b", [
            { op: "bin:-", a: "x", b: "y" },
            { op: "bin:-", a: "x", b: "y" },
            { op: "bin:-", a: "x", b: "y" },
          ]),
        ),
      ],
      { minTokens: 3, mode: "renamed" },
    );
    expect(groups.map((g) => g.instances.length)).toEqual([3, 2, 2]);
  });

  it("keeps every strict match in renamed and loose (item 5)", () => {
    // Strict finds the 4-code-token prefix; the longer projected run fails
    // the one-to-one check, so non-strict modes must still recover it.
    const streams = [
      stream("a.ts", [
        "bin:+",
        "bin:+",
        "id:a",
        "/",
        "id:b",
        "/",
        "/",
        "id:a",
        "/",
        "/",
      ]),
      stream("b.ts", [
        "bin:+",
        "bin:+",
        "id:a",
        "/",
        "id:b",
        "/",
        "/",
        "id:b",
        "/",
        "/",
      ]),
    ];
    const strict = detectClones(streams, { minTokens: 4, mode: "strict" });
    expect(strict).toHaveLength(1);
    expect(strict[0]!.tokenLength).toBe(4);
    for (const mode of ["renamed", "loose"] as const) {
      const groups = detectClones(streams, { minTokens: 4, mode });
      expect(
        groups.some(
          (g) =>
            g.instances.some(
              (i) => i.filePath === "a.ts" && i.tokenStart === 0,
            ) &&
            g.instances.some(
              (i) => i.filePath === "b.ts" && i.tokenStart === 0,
            ),
        ),
      ).toBe(true);
    }
  });
});

describe("projectCloneToken", () => {
  it("collapses identifier names and keeps :optional and #private distinct", () => {
    for (const mode of ["renamed", "loose"] as const) {
      expect(projectCloneToken("id:foo", mode)).toBe("id:*");
      expect(projectCloneToken("id:foo:optional", mode)).toBe("id:*:optional");
      expect(projectCloneToken("id:#foo", mode)).toBe("id:#*");
    }
  });

  it("matches built-in JSX tags exactly and renames component tags", () => {
    for (const token of [
      "jsx:div",
      "jsx:span",
      "jsx:p",
      "jsx:my-el",
      "jsx:a",
      "jsx:className",
      "jsx:data-n",
      "jsx:close",
      "jsx:open",
      "jsx:open:self",
      "jsx:member",
      "jsx:ns-name",
      "jsx:attr",
      "jsx:spread",
      "jsx:spread-child",
      "jsx:expr",
      "jsx:fragment",
      "jsx:fragment:open",
      "jsx:fragment:close",
    ]) {
      for (const mode of ["renamed", "loose"] as const) {
        expect(projectCloneToken(token, mode)).toBe(token);
      }
    }
    for (const mode of ["renamed", "loose"] as const) {
      expect(projectCloneToken("jsx:Foo", mode)).toBe("jsx:*");
      expect(projectCloneToken("jsx:Bar", mode)).toBe("jsx:*");
    }
  });

  it("collapses literals to their kind in loose and treats JSX text as a literal", () => {
    expect(projectCloneToken("lit:s:hello", "renamed")).toBe("lit:s:hello");
    expect(projectCloneToken("lit:s:hello", "loose")).toBe("lit:s:*");
    expect(projectCloneToken("lit:n:42", "loose")).toBe("lit:n:*");
    expect(projectCloneToken("lit:re:/ab+c/gi", "loose")).toBe("lit:re:*");
    expect(projectCloneToken("lit:b:true", "loose")).toBe("lit:b:*");
    expect(projectCloneToken("lit:big:10n", "loose")).toBe("lit:big:*");
    expect(projectCloneToken("lit:null", "loose")).toBe("lit:null");
    expect(projectCloneToken("lit:?", "loose")).toBe("lit:?");
    expect(projectCloneToken("lit:jsx:Hello", "renamed")).toBe("lit:jsx:Hello");
    expect(projectCloneToken("lit:jsx:Hello", "loose")).toBe("lit:jsx:*");
    expect(projectCloneToken("tpl:hi ", "renamed")).toBe("tpl:hi ");
    expect(projectCloneToken("tpl:hi ", "loose")).toBe("tpl:*");
  });

  it("never changes markers, keywords, operators, ts:* types or :optional suffixes", () => {
    for (const token of [
      "/",
      "hole",
      "block",
      "f:id",
      "f:source",
      "if",
      "for",
      "for-in",
      "for-of",
      "while",
      "do",
      "switch",
      "case",
      "try",
      "catch",
      "throw",
      "return",
      "break",
      "continue",
      "label",
      "debugger",
      "with",
      "empty",
      "class",
      "class:static",
      "cond",
      "seq",
      "new",
      "chain",
      "spread",
      "rest",
      "await",
      "tagged",
      "this",
      "super",
      "meta",
      "import()",
      "array",
      "object",
      "pattern:array",
      "pattern:object",
      "pattern:default",
      "v8",
      "export",
      "export:default",
      "export:type",
      "import",
      "import:type",
      "import:default",
      "import:ns",
      "import:spec",
      "ts:any",
      "ts:string",
      "ts:number",
      "ts:optional-type",
      "ts:prop:optional",
      "ts:ref",
      "ts:union",
      "ts:array",
      "ts:tuple",
      "ts:infer",
      "bin:+",
      "bin:*",
      "logic:&&",
      "un:!",
      "upd:++:pre",
      "assign:=",
      "member",
      "member:optional",
      "member[]",
      "member[]:optional",
      "call",
      "call:optional",
      "fn",
      "fn:async:generator",
      "var:const",
      "prop:init",
      "method:constructor",
      "field:readonly",
      "decorator",
    ]) {
      for (const mode of ["renamed", "loose"] as const) {
        expect(projectCloneToken(token, mode)).toBe(token);
      }
    }
  });

  it("returns strict tokens unchanged", () => {
    for (const token of ["id:foo", "jsx:Foo", "lit:s:hi", "if", "/"]) {
      expect(projectCloneToken(token, "strict")).toBe(token);
    }
  });
});

describe("detectClones with modes over extractor streams", () => {
  it("matches JSX text only in loose mode (<p>Hello</p> vs <p>Bye</p>)", () => {
    const a = streamFrom(
      "const q = 1 + 1;\nexport const el = <p>Hello</p>;\n",
      "a.tsx",
    );
    const b = streamFrom(
      "const q = 1 - 1;\nexport const el = <p>Bye</p>;\n",
      "b.tsx",
    );
    for (const mode of ["strict", "renamed"] as const) {
      expect(detectClones([a, b], { minTokens: 9, mode })).toEqual([]);
    }
    const groups = detectClones([a, b], { minTokens: 9, mode: "loose" });
    expect(groups).toHaveLength(1);
    expect(groups[0]!.mode).toBe("loose");
  });

  it("matches built-in JSX tags exactly (div never matches span)", () => {
    const a = streamFrom(
      "const q = 1 + 1;\nexport const el = <div>x</div>;\n",
      "a.tsx",
    );
    const b = streamFrom(
      "const q = 1 - 1;\nexport const el = <span>x</span>;\n",
      "b.tsx",
    );
    for (const mode of ["strict", "renamed", "loose"] as const) {
      expect(detectClones([a, b], { minTokens: 8, mode })).toEqual([]);
    }
  });

  it("renames component JSX tags (Foo matches Bar)", () => {
    const a = streamFrom(
      "const q = 1 + 1;\nexport const el = <Foo>x</Foo>;\n",
      "a.tsx",
    );
    const b = streamFrom(
      "const q = 1 - 1;\nexport const el = <Bar>x</Bar>;\n",
      "b.tsx",
    );
    expect(detectClones([a, b], { minTokens: 8, mode: "strict" })).toEqual([]);
    const groups = detectClones([a, b], { minTokens: 8, mode: "renamed" });
    expect(groups).toHaveLength(1);
  });

  it("does not rename a component into a built-in tag (Foo vs div)", () => {
    const a = streamFrom(
      "const q = 1 + 1;\nexport const el = <Foo>x</Foo>;\n",
      "a.tsx",
    );
    const b = streamFrom(
      "const q = 1 - 1;\nexport const el = <div>x</div>;\n",
      "b.tsx",
    );
    expect(detectClones([a, b], { minTokens: 8, mode: "renamed" })).toEqual([]);
    expect(detectClones([a, b], { minTokens: 8, mode: "strict" })).toEqual([]);
    expect(detectClones([a, b], { minTokens: 8, mode: "loose" })).toEqual([]);
  });

  it("never groups copies importing different modules, in any mode", () => {
    const a = streamFrom(
      'const q = 1 + 1;\nimport { a } from "./same";\nexport const k = 1;\n',
      "a.ts",
    );
    const b = streamFrom(
      'const q = 1 - 1;\nimport { a } from "./other";\nexport const k = 1;\n',
      "b.ts",
    );
    for (const mode of ["strict", "renamed", "loose"] as const) {
      expect(detectClones([a, b], { minTokens: 8, mode })).toEqual([]);
    }
  });

  it("groups copies importing the same module (control)", () => {
    const a = streamFrom(
      'const q = 1 + 1;\nimport { a } from "./same";\nexport const k = 1;\n',
      "a.ts",
    );
    const b = streamFrom(
      'const q = 1 - 1;\nimport { a } from "./same";\nexport const k = 1;\n',
      "b.ts",
    );
    for (const mode of ["strict", "renamed", "loose"] as const) {
      expect(detectClones([a, b], { minTokens: 8, mode })).toHaveLength(1);
    }
  });

  it("matches namespaced tags only when the parts match (a:b vs a:c)", () => {
    const a = streamFrom(
      "const q = 1 + 1;\nexport const el = <a:b>x</a:b>;\n",
      "a.tsx",
    );
    const b = streamFrom(
      "const q = 1 - 1;\nexport const el = <a:c>x</a:c>;\n",
      "b.tsx",
    );
    for (const mode of ["strict", "renamed", "loose"] as const) {
      expect(detectClones([a, b], { minTokens: 12, mode })).toEqual([]);
    }
    const sameB = streamFrom(
      "const q = 1 - 1;\nexport const el = <a:b>x</a:b>;\n",
      "b.tsx",
    );
    for (const mode of ["strict", "renamed", "loose"] as const) {
      expect(detectClones([a, sameB], { minTokens: 12, mode })).toHaveLength(1);
    }
  });

  it("never groups code naming different modules, in any mode (#333 r2)", () => {
    // Each floor sits above every shared sub-run that excludes the
    // differing module literal, so only a run covering it could qualify.
    const render = (statement: string, op: string) =>
      `const q = 1 ${op} 1;\n${statement}\n`;
    const cases: [string, string, number][] = [
      ["import a = require('m');", "import a = require('n');", 6],
      ["declare module 'm' {}", "declare module 'n' {}", 4],
      [
        "import a from 'm' with {type:'json'};",
        "import a from 'm' with {type:'css'};",
        9,
      ],
      ["const a = require('m');", "const a = require('n');", 7],
    ];
    for (const [left, right, minTokens] of cases) {
      const streams = [
        streamFrom(render(left, "+"), "a.ts"),
        streamFrom(render(right, "-"), "b.ts"),
      ];
      for (const mode of ["strict", "renamed", "loose"] as const) {
        expect(detectClones(streams, { minTokens, mode })).toEqual([]);
      }
      // Control: the same statement in both files still groups everywhere.
      const control = [
        streamFrom(render(left, "+"), "a.ts"),
        streamFrom(render(left, "-"), "b.ts"),
      ];
      expect(detectClones(control, { minTokens, mode: "loose" })).toHaveLength(
        1,
      );
    }
  });

  it("keeps the bare name `require` exact in renamed mode", () => {
    // `require('m')` must not rename-match a differently-named call.
    const render = (statement: string, op: string) =>
      `const q = 1 ${op} 1;\n${statement}\n`;
    const streams = [
      streamFrom(render("const a = require('m');", "+"), "a.ts"),
      streamFrom(render("const b = foo('m');", "-"), "b.ts"),
    ];
    expect(detectClones(streams, { minTokens: 7, mode: "renamed" })).toEqual(
      [],
    );
    const control = [
      streamFrom(render("const a = require('m');", "+"), "a.ts"),
      streamFrom(render("const b = require('m');", "-"), "b.ts"),
    ];
    expect(
      detectClones(control, { minTokens: 7, mode: "renamed" }),
    ).toHaveLength(1);
  });

  it("renames member tags one-to-one (Foo.Bar matches X.Y)", () => {
    const a = streamFrom(
      "const q = 1 + 1;\nexport const el = <Foo.Bar>x</Foo.Bar>;\n",
      "a.tsx",
    );
    const b = streamFrom(
      "const q = 1 - 1;\nexport const el = <X.Y>x</X.Y>;\n",
      "b.tsx",
    );
    expect(detectClones([a, b], { minTokens: 10, mode: "strict" })).toEqual([]);
    const groups = detectClones([a, b], { minTokens: 10, mode: "renamed" });
    expect(groups).toHaveLength(1);
    expect(groups[0]!.mode).toBe("renamed");
  });

  it("rejects collapsed member tags (Foo.Bar vs X.X)", () => {
    const a = streamFrom(
      "const q = 1 + 1;\nexport const el = <Foo.Bar>x</Foo.Bar>;\n",
      "a.tsx",
    );
    const b = streamFrom(
      "const q = 1 - 1;\nexport const el = <X.X>x</X.X>;\n",
      "b.tsx",
    );
    expect(detectClones([a, b], { minTokens: 10, mode: "renamed" })).toEqual(
      [],
    );
  });
});

describe("detectClones one-to-one names with suffixes, privates and types", () => {
  const spanned = (left: string, right: string, prefix: string): string[] => [
    prefix,
    "bin:+",
    left,
    "/",
    right,
    "/",
    "/",
  ];

  it("matches optional names only with optional names (a? matches b?)", () => {
    const optionalArgs = [
      stream("a.ts", spanned("id:a:optional", "id:b:optional", "a-pre")),
      stream("b.ts", spanned("id:x:optional", "id:y:optional", "b-pre")),
    ];
    expect(
      detectClones(optionalArgs, { minTokens: 3, mode: "renamed" }),
    ).toHaveLength(1);
    const mixed = [
      stream("a.ts", spanned("id:a", "id:b", "a-pre")),
      stream("b.ts", spanned("id:x:optional", "id:y", "b-pre")),
    ];
    expect(detectClones(mixed, { minTokens: 3, mode: "renamed" })).toEqual([]);
  });

  it("keeps private names in their own family (#a renames with #x, not a)", () => {
    const privates = [
      stream("a.ts", spanned("id:#a", "id:b", "a-pre")),
      stream("b.ts", spanned("id:#x", "id:y", "b-pre")),
    ];
    expect(
      detectClones(privates, { minTokens: 3, mode: "renamed" }),
    ).toHaveLength(1);
    const cross = [
      stream("a.ts", spanned("id:#a", "id:b", "a-pre")),
      stream("b.ts", spanned("id:x", "id:y", "b-pre")),
    ];
    expect(detectClones(cross, { minTokens: 3, mode: "renamed" })).toEqual([]);
  });

  it("renames type names (ts:ref id:Foo matches id:Bar)", () => {
    const streams = [
      stream("a.ts", [
        "a-pre",
        "ts:ref",
        "id:Foo",
        "/",
        "ts:tuple",
        "ts:number",
        "/",
        "/",
      ]),
      stream("b.ts", [
        "b-pre",
        "ts:ref",
        "id:Bar",
        "/",
        "ts:tuple",
        "ts:number",
        "/",
        "/",
      ]),
    ];
    expect(detectClones(streams, { minTokens: 4, mode: "strict" })).toEqual([]);
    const groups = detectClones(streams, { minTokens: 4, mode: "renamed" });
    expect(groups).toHaveLength(1);
  });

  it("sees every name in the span, even after many closes", () => {
    const slashed = (left: string, right: string, prefix: string): string[] => [
      prefix,
      "bin:+",
      left,
      "/",
      "/",
      "/",
      "/",
      "/",
      right,
      "/",
      "/",
    ];
    const matching = detectClones(
      [
        stream("a.ts", slashed("id:a", "id:b", "a-pre")),
        stream("b.ts", slashed("id:x", "id:y", "b-pre")),
      ],
      { minTokens: 3, mode: "renamed" },
    );
    expect(matching).toHaveLength(1);

    const falseRename = detectClones(
      [
        stream("a.ts", slashed("id:a", "id:b", "a-pre")),
        stream("b.ts", slashed("id:x", "id:x", "b-pre")),
      ],
      { minTokens: 3, mode: "renamed" },
    );
    expect(falseRename).toEqual([]);
  });

  it("keys a var and a component of the same name as one name", () => {
    const shared = [
      stream("a.ts", ["a-pre", "func", "id:Foo", "/", "jsx:Foo", "/", "/"]),
      stream("b.ts", ["b-pre", "func", "id:X", "/", "jsx:Y", "/", "/"]),
    ];
    expect(detectClones(shared, { minTokens: 3, mode: "renamed" })).toEqual([]);
    const same = [
      stream("a.ts", ["a-pre", "func", "id:Foo", "/", "jsx:Foo", "/", "/"]),
      stream("b.ts", ["b-pre", "func", "id:X", "/", "jsx:X", "/", "/"]),
    ];
    expect(detectClones(same, { minTokens: 3, mode: "renamed" })).toHaveLength(
      1,
    );
  });

  it("counts the optional spelling of a name as the same name (#333 r2)", () => {
    // The floor covers every sub-run shorter than the full function, so
    // only the whole span can qualify in either of these pairs.
    const renamed = (
      leftBody: string,
      leftParam: string,
      rightBody: string,
      rightParam: string,
    ) => [
      streamFrom(
        `function f(${leftParam}){g(${leftBody});h(${leftBody});}\n`,
        "a.ts",
      ),
      streamFrom(
        `function f(${rightParam}){g(${rightBody});h(${rightBody});}\n`,
        "b.ts",
      ),
    ];
    for (const mode of ["renamed", "loose"] as const) {
      // Param `x?` re-used as `x` vs param `y?` with body on another name.
      expect(
        detectClones(renamed("x", "x?:string", "z", "y?:string"), {
          minTokens: 7,
          mode,
        }),
      ).toEqual([]);
      expect(
        detectClones(renamed("z", "x?:string", "y", "y?:string"), {
          minTokens: 7,
          mode,
        }),
      ).toEqual([]);
      // Same shape with the body on the parameter name still matches.
      expect(
        detectClones(renamed("x", "x?:string", "y", "y?:string"), {
          minTokens: 7,
          mode,
        }),
      ).toHaveLength(1);
    }
  });
});

/** Normalise a token to the shape the projection table classifies. */
function shapeOf(token: string): string {
  if (token === "/" || token === "hole" || token === "block") return token;
  if (token.startsWith("f:")) return "f:<field>";
  if (token.startsWith("id:#")) return "id:#<name>";
  if (token.startsWith("id:")) {
    return token.endsWith(":optional") ? "id:<name>:optional" : "id:<name>";
  }
  if (token.startsWith("lit:")) {
    const kind = token.split(":")[1]!;
    return kind === "null" || kind === "?" ? token : `lit:${kind}:<value>`;
  }
  if (token.startsWith("tpl:")) return "tpl:<raw>";
  if (token.startsWith("jsx:")) return "jsx:<tag>";
  const colon = token.indexOf(":");
  return colon === -1 ? token : token.slice(0, colon);
}

/** One token per shape, as the projection must treat it. */
const SHAPE_EXEMPLARS: Record<string, string> = {
  "/": "/",
  hole: "hole",
  block: "block",
  "f:<field>": "f:id",
  "id:<name>": "id:foo",
  "id:<name>:optional": "id:foo:optional",
  "id:#<name>": "id:#foo",
  "jsx:<tag>": "jsx:Foo",
  "lit:s:<value>": "lit:s:hi",
  "lit:n:<value>": "lit:n:42",
  "lit:re:<value>": "lit:re:/x/gi",
  "lit:b:<value>": "lit:b:true",
  "lit:big:<value>": "lit:big:1n",
  "lit:null": "lit:null",
  "lit:?": "lit:?",
  "lit:jsx:<value>": "lit:jsx:Hello",
  "tpl:<raw>": "tpl:hi ",
  if: "if",
  for: "for",
  "for-in": "for-in",
  "for-of": "for-of",
  while: "while",
  do: "do",
  switch: "switch",
  case: "case",
  try: "try",
  catch: "catch",
  throw: "throw",
  return: "return",
  break: "break",
  continue: "continue",
  label: "label",
  debugger: "debugger",
  with: "with",
  empty: "empty",
  class: "class",
  cond: "cond",
  seq: "seq",
  new: "new",
  chain: "chain",
  spread: "spread",
  rest: "rest",
  await: "await",
  tagged: "tagged",
  this: "this",
  super: "super",
  meta: "meta",
  "import()": "import()",
  array: "array",
  object: "object",
  pattern: "pattern:array",
  v8: "v8",
  export: "export",
  import: "import",
  bin: "bin:+",
  logic: "logic:&&",
  un: "un:!",
  upd: "upd:++:pre",
  assign: "assign:=",
  member: "member",
  "member[]": "member[]",
  call: "call",
  fn: "fn",
  var: "var:const",
  prop: "prop:init",
  method: "method:method",
  field: "field",
  ts: "ts:string",
  jsx: "jsx",
  yield: "yield",
  decorator: "decorator",
};

/** Shapes that hold a name (may differ in `renamed`; one-to-one checked). */
const NAME_SHAPES = new Set(["id:<name>", "id:<name>:optional", "id:#<name>"]);

/** Shapes that hold a literal value (may differ in `loose`, kind kept). */
const LITERAL_SHAPES = new Set([
  "lit:s:<value>",
  "lit:n:<value>",
  "lit:re:<value>",
  "lit:b:<value>",
  "lit:big:<value>",
]);

describe("clone token shape coverage", () => {
  const corpus = [
    'import * as ns from "./ns";',
    'import d, { a, b as c } from "./mod";',
    'import "./side";',
    'export * from "./re";',
    'export { q } from "./rq";',
    "export default function g0() { return 1; }",
    'const dyn = import("./d");',
    'type T = import("./t").U;',
    'export const s = "str", n = 42, r = /abc/gi, bl = true, big = 10n, nu = null;',
    "export const tpl = `hi ${a} ${n} there`;",
    "export const arr = [1, , 3];",
    "export const obj = { k: s, [n]: bl };",
    "export const spreadArr = [...arr, s];",
    "export const cond = s ? a : b;",
    "export const seq = (n, s);",
    "export const newExpr = new ns.Foo();",
    "export const tagged = ns`x`;",
    "export async function* gen(x: Foo<Bar>, y?: number): Promise<Baz | null> { yield* 1; await s; return x?.y?.(y); }",
    "export function f(x: Foo) { label: for (const k in x) { continue label; } while (x) { break; } do { x; } while (x); switch (x) { case 1: throw new Error(); default: ; } try { x; } catch (e) { debugger; } with (obj) { x; } }",
    "export class C { #priv = 1; static readonly RO = 2; declare dc: string; get g() { return this.#priv; } private h() {} }",
    "export const { aa, bb: cc } = obj;",
    "export const [p1, ...p2] = arr;",
    'export const dv = <div className="x" data-n={n}>Text {b}</div>;',
    "export const comp = <Foo.Bar {...obj}><Baz /></Foo.Bar>;",
    "export const frag = <><span>x</span><>{y}</></>;",
    "export const self = <br />;",
    "export type Pair = [a: string?, b: number];",
    "export let lb: bigint; let st: string; let un: unknown; let any: any; let vd: void; let sy: symbol; let ob: object; let bv: boolean; let nv: never;",
    "export interface I { m?: string; [k: string]: number; }",
    "export enum E { A, B = 1 }",
    "export namespace M { export const x = 1; }",
    "export type U = keyof Foo; export type R = readonly string[];",
    "export type Fn = (x: number) => string;",
    "export type Mapped = { [K in Keys]: string };",
    "export const opt = a?.b?.(); const opt2 = c?.[d];",
    "for (const item of arr) { item; }",
    "export class D { constructor(private readonly z: number) {} }",
    "export const tq = (() => typeof s)();",
    "export const unexp = !s, up = n++, um = --n, asg = (n += 2), ex = (a as string), sat = obj satisfies object, nn = s!;",
    "export const log = n && s || bl ?? false;",
    "export const meta = import.meta.url;",
    "export class S extends B { f() { return super.f(); } static { S.y = 1; } }",
    "{ let q = 1; }",
  ].join("\n");

  it("classifies every shape the extractor emits (new shape fails here)", () => {
    const [actual] = [streamFrom(corpus, "a.tsx")];
    const unseen = new Set<string>();
    for (const token of actual.tokens) {
      const shape = shapeOf(token);
      if (!(shape in SHAPE_EXEMPLARS)) unseen.add(shape);
    }
    expect([...unseen].sort()).toEqual([]);
  });

  it("projects every exemplar like its shape class says", () => {
    for (const [shape, token] of Object.entries(SHAPE_EXEMPLARS)) {
      expect(shapeOf(token)).toBe(shape);
      expect(projectCloneToken(token, "strict")).toBe(token);
      if (NAME_SHAPES.has(shape)) {
        expect(projectCloneToken(token, "renamed")).not.toBe(token);
        expect(projectCloneToken(token, "loose")).toBe(
          projectCloneToken(token, "renamed"),
        );
      } else if (LITERAL_SHAPES.has(shape)) {
        expect(projectCloneToken(token, "renamed")).toBe(token);
        expect(projectCloneToken(token, "loose")).toContain("*");
      } else if (shape === "lit:jsx:<value>") {
        expect(projectCloneToken(token, "renamed")).toBe(token);
        expect(projectCloneToken(token, "loose")).toBe("lit:jsx:*");
      } else if (shape === "tpl:<raw>") {
        expect(projectCloneToken(token, "renamed")).toBe(token);
        expect(projectCloneToken(token, "loose")).toBe("tpl:*");
      } else if (shape === "jsx:<tag>") {
        expect(projectCloneToken(token, "renamed")).toBe("jsx:*");
      } else {
        expect(projectCloneToken(token, "renamed")).toBe(token);
        expect(projectCloneToken(token, "loose")).toBe(token);
      }
    }
  });

  it("treats every corpus token like its shape table says", () => {
    const [actual] = [streamFrom(corpus, "a.tsx")];
    for (const token of new Set(actual.tokens)) {
      const shape = shapeOf(token);
      if (NAME_SHAPES.has(shape)) {
        expect(projectCloneToken(token, "renamed")).not.toBe(token);
        expect(projectCloneToken(token, "loose")).toBe(
          projectCloneToken(token, "renamed"),
        );
        expect(projectCloneToken(token, "strict")).toBe(token);
      } else if (LITERAL_SHAPES.has(shape)) {
        expect(projectCloneToken(token, "renamed")).toBe(token);
        expect(projectCloneToken(token, "loose")).toContain("*");
      } else if (shape === "lit:jsx:<value>") {
        expect(projectCloneToken(token, "renamed")).toBe(token);
        expect(projectCloneToken(token, "loose")).toBe("lit:jsx:*");
      } else if (shape === "tpl:<raw>") {
        expect(projectCloneToken(token, "renamed")).toBe(token);
        expect(projectCloneToken(token, "loose")).toBe("tpl:*");
      } else if (shape === "jsx:<tag>") {
        const name = token.slice(4);
        const expected = /^[A-Z]/.test(name) ? "jsx:*" : token;
        expect(projectCloneToken(token, "renamed")).toBe(expected);
        expect(projectCloneToken(token, "loose")).toBe(expected);
      } else {
        expect(projectCloneToken(token, "renamed")).toBe(token);
        expect(projectCloneToken(token, "loose")).toBe(token);
      }
    }
  });
});

describe("clone cut stats", () => {
  // `if +` is an exact repeat inside the longer renamed run `if + x` / `if + y`.
  const nested = [
    stream("a.ts", ["if", "op:+", "id:x"]),
    stream("b.ts", ["if", "op:+", "id:y"]),
  ];

  it("does not count a match that sits inside a kept group", () => {
    const stats = { oversizeGroupsDropped: 0, cappedGroupsDropped: 0 };
    const kept = detectClones(
      nested,
      { minTokens: 2, mode: "renamed", maxGroups: 1 },
      stats,
    );
    expect(kept).toEqual(
      detectClones(nested, { minTokens: 2, mode: "renamed" }),
    );
    expect(stats.cappedGroupsDropped).toBe(0);
  });

  it("counts a group that the cap removed", () => {
    const streams = [
      ...nested,
      stream("c.ts", ["var:let", "op:-"]),
      stream("d.ts", ["var:let", "op:-"]),
    ];
    const options = { minTokens: 2, mode: "renamed" as const };
    expect(detectClones(streams, options)).toHaveLength(2);
    const stats = { oversizeGroupsDropped: 0, cappedGroupsDropped: 0 };
    detectClones(streams, { ...options, maxGroups: 1 }, stats);
    expect(stats.cappedGroupsDropped).toBe(1);
  });
});
