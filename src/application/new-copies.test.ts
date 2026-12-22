import { describe, expect, it } from "bun:test";

import type { CloneStream } from "./clone-detection";
import { computeNewCopies } from "./new-copies";

function stream(filePath: string, tokens: readonly string[]): CloneStream {
  return { filePath, tokens, lines: tokens.map((_, i) => i + 1) };
}

function block(n: number, prefix = "t"): string[] {
  return Array.from({ length: n }, (_, i) => `${prefix}${i}`);
}

function allAdded(...streams: CloneStream[]): Map<string, Set<number>> {
  return new Map(streams.map((s) => [s.filePath, new Set(s.lines)]));
}

function run(
  base: readonly CloneStream[],
  head: readonly CloneStream[],
  addedLines: ReadonlyMap<string, ReadonlySet<number>>,
  minTokens = 4,
) {
  return computeNewCopies({
    baseStreams: base,
    headStreams: head,
    addedLines,
    minTokens,
  });
}

const HASH = expect.any(String);

describe("computeNewCopies", () => {
  it("fails a first copy on added lines and names the new file", () => {
    const rows = run(
      [stream("src/a.ts", block(10))],
      [stream("src/a.ts", block(10)), stream("src/b.ts", block(10))],
      allAdded(stream("src/b.ts", block(10))),
    );
    expect(rows).toEqual([
      {
        file_path: "src/b.ts",
        line_start: 1,
        line_end: 10,
        another_file_path: "src/a.ts",
        another_line_start: 1,
        another_line_end: 10,
        copied_tokens: 10,
        block_hash: HASH,
      },
    ]);
  });

  it("fails a third copy on added lines only", () => {
    const rows = run(
      [stream("src/a.ts", block(10)), stream("src/m.ts", block(10))],
      [
        stream("src/a.ts", block(10)),
        stream("src/m.ts", block(10)),
        stream("src/z.ts", block(10)),
      ],
      allAdded(stream("src/z.ts", block(10))),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ file_path: "src/z.ts", copied_tokens: 10 });
  });

  it("fails a copy that gets longer and names the file that grew", () => {
    const rows = run(
      [stream("src/a.ts", block(20)), stream("src/b.ts", block(12))],
      [stream("src/a.ts", block(20)), stream("src/b.ts", block(20))],
      new Map([["src/b.ts", new Set([13, 14, 15, 16, 17, 18, 19, 20])]]),
    );
    expect(rows).toEqual([
      {
        file_path: "src/b.ts",
        line_start: 10,
        line_end: 20,
        another_file_path: "src/a.ts",
        another_line_start: 10,
        another_line_end: 20,
        copied_tokens: 11,
        block_hash: HASH,
      },
    ]);
  });

  it("splits a copy with one changed token in the middle into two blocks", () => {
    const changedCopy = block(20);
    changedCopy[10] = "changed-token";
    const rows = run(
      [stream("src/a.ts", block(20))],
      [stream("src/a.ts", block(20)), stream("src/b.ts", changedCopy)],
      allAdded(stream("src/b.ts", changedCopy)),
    );
    expect(
      rows.map((r) => [r.line_start, r.line_end, r.copied_tokens]),
    ).toEqual([
      [1, 10, 10],
      [12, 20, 9],
    ]);
  });

  it("passes a renamed file holding an old copy", () => {
    const rows = run(
      [stream("src/a.ts", block(10)), stream("src/old.ts", block(10))],
      [stream("src/a.ts", block(10)), stream("src/new.ts", block(10))],
      new Map(),
    );
    expect(rows).toEqual([]);
  });

  it("blames the paste, not a renamed file holding the original", () => {
    const rows = run(
      [stream("src/a.ts", block(10)), stream("src/old.ts", block(10))],
      [
        stream("src/a.ts", block(10)),
        stream("src/new.ts", block(10)),
        stream("src/z.ts", block(10)),
      ],
      allAdded(stream("src/z.ts", block(10))),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.file_path).toBe("src/z.ts");
  });

  it("passes a bug fix inside one copy", () => {
    const fixed = block(20);
    fixed[10] = "fixed-token";
    const rows = run(
      [stream("src/a.ts", block(20)), stream("src/b.ts", block(20))],
      [stream("src/a.ts", block(20)), stream("src/b.ts", fixed)],
      new Map([["src/b.ts", new Set([11])]]),
    );
    expect(rows).toEqual([]);
  });

  it("passes the same edit applied to both copies", () => {
    const fixed = block(20);
    fixed[10] = "fixed-token";
    const rows = run(
      [stream("src/a.ts", block(20)), stream("src/b.ts", block(20))],
      [stream("src/a.ts", fixed), stream("src/b.ts", fixed)],
      new Map([
        ["src/a.ts", new Set([11])],
        ["src/b.ts", new Set([11])],
      ]),
    );
    expect(rows).toEqual([]);
  });

  it("passes a symbol renamed everywhere", () => {
    const renamed = block(20);
    renamed[3] = "sym2";
    renamed[13] = "sym2";
    const rows = run(
      [stream("src/a.ts", block(20)), stream("src/b.ts", block(20))],
      [stream("src/a.ts", renamed), stream("src/b.ts", renamed)],
      new Map([
        ["src/a.ts", new Set([4, 14])],
        ["src/b.ts", new Set([4, 14])],
      ]),
    );
    expect(rows).toEqual([]);
  });

  it("passes a shorter copy and a removed copy", () => {
    const base = [stream("src/a.ts", block(20)), stream("src/b.ts", block(20))];
    expect(
      run(
        base,
        [stream("src/a.ts", block(20)), stream("src/b.ts", block(9))],
        new Map(),
      ),
    ).toEqual([]);
    expect(run(base, [stream("src/a.ts", block(20))], new Map())).toEqual([]);
  });

  it("passes lines that only move within a file", () => {
    const moved = [...block(20).slice(10), ...block(20).slice(0, 10)];
    const rows = run(
      [stream("src/a.ts", block(20)), stream("src/b.ts", block(20))],
      [stream("src/a.ts", block(20)), stream("src/b.ts", moved)],
      new Map([["src/b.ts", new Set(block(10).map((_, i) => i + 11))]]),
    );
    expect(rows).toEqual([]);
  });

  it("passes a block moved from one file to another", () => {
    const rows = run(
      [stream("src/a.ts", block(20)), stream("src/b.ts", block(3, "x"))],
      [
        stream("src/a.ts", block(3, "x")),
        stream("src/b.ts", [...block(3, "x"), ...block(20)]),
      ],
      allAdded(stream("src/b.ts", [...block(3, "x"), ...block(20)])),
    );
    expect(rows).toEqual([]);
  });

  it("passes two files swapping their content", () => {
    const rows = run(
      [stream("src/x.ts", block(12, "p")), stream("src/y.ts", block(12, "q"))],
      [stream("src/x.ts", block(12, "q")), stream("src/y.ts", block(12, "p"))],
      allAdded(
        stream("src/x.ts", block(12, "q")),
        stream("src/y.ts", block(12, "p")),
      ),
    );
    expect(rows).toEqual([]);
  });

  it("fails a second copy inside the same file at the new occurrence", () => {
    const rows = run(
      [stream("src/a.ts", block(10))],
      [stream("src/a.ts", [...block(10), ...block(10)])],
      new Map([["src/a.ts", new Set(block(10).map((_, i) => i + 11))]]),
    );
    expect(rows).toEqual([
      {
        file_path: "src/a.ts",
        line_start: 11,
        line_end: 20,
        another_file_path: "src/a.ts",
        another_line_start: 1,
        another_line_end: 10,
        copied_tokens: 10,
        block_hash: HASH,
      },
    ]);
  });

  it("blames a paste above the original, not the original", () => {
    const rows = run(
      [stream("src/a.ts", block(10))],
      [stream("src/a.ts", [...block(10), ...block(10)])],
      new Map([["src/a.ts", new Set(block(10).map((_, i) => i + 1))]]),
    );
    expect(rows).toEqual([
      {
        file_path: "src/a.ts",
        line_start: 1,
        line_end: 10,
        another_file_path: "src/a.ts",
        another_line_start: 11,
        another_line_end: 20,
        copied_tokens: 10,
        block_hash: HASH,
      },
    ]);
  });

  it("counts a block new to the repo pasted twice as one finding", () => {
    const rows = run(
      [stream("src/a.ts", block(3, "x"))],
      [
        stream("src/a.ts", block(3, "x")),
        stream("src/b.ts", block(20)),
        stream("src/c.ts", block(20)),
      ],
      allAdded(stream("src/b.ts", block(20)), stream("src/c.ts", block(20))),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.file_path).toBe("src/b.ts");
    expect(rows[0]?.another_file_path).toBe("src/c.ts");
  });

  it("counts two pastes of an existing block as two findings", () => {
    const rows = run(
      [stream("src/a.ts", block(20))],
      [
        stream("src/a.ts", block(20)),
        stream("src/b.ts", block(20)),
        stream("src/c.ts", block(20)),
      ],
      allAdded(stream("src/b.ts", block(20)), stream("src/c.ts", block(20))),
    );
    expect(rows.map((r) => r.file_path)).toEqual(["src/b.ts", "src/c.ts"]);
  });

  it("blames the file that gained the copy, not a touched original", () => {
    const edited = block(20);
    edited[0] = "edited-token";
    const rows = run(
      [stream("src/a.ts", block(20)), stream("src/b.ts", block(3, "x"))],
      [
        stream("src/a.ts", edited),
        stream("src/b.ts", [...block(3, "x"), ...block(20)]),
      ],
      new Map([
        ["src/a.ts", new Set([1])],
        ["src/b.ts", new Set(block(20).map((_, i) => i + 4))],
      ]),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      file_path: "src/b.ts",
      line_start: 5,
      line_end: 23,
      another_file_path: "src/a.ts",
      another_line_start: 2,
      another_line_end: 20,
      copied_tokens: 19,
    });
  });

  it("passes an unchanged repeated table and finds a grown row once", () => {
    const period = block(6);
    const table = (rowsCount: number) =>
      stream(
        "src/t.ts",
        Array.from({ length: rowsCount }, () => period).flat(),
      );
    expect(run([table(5)], [table(5)], new Map())).toEqual([]);
    const grown = run(
      [table(5)],
      [table(6)],
      new Map([["src/t.ts", new Set([31, 32, 33, 34, 35, 36])]]),
    );
    expect(grown).toHaveLength(1);
    expect(grown[0]).toMatchObject({
      file_path: "src/t.ts",
      line_start: 28,
      line_end: 36,
      copied_tokens: 9,
    });
  });

  it("keeps one span when another file holds only part of the block", () => {
    const rows = run(
      [
        stream("src/a.ts", block(20)),
        stream("src/0.ts", block(20).slice(5, 15)),
      ],
      [
        stream("src/a.ts", block(20)),
        stream("src/0.ts", block(20).slice(5, 15)),
        stream("src/z.ts", block(20)),
      ],
      allAdded(stream("src/z.ts", block(20))),
    );
    expect(rows).toEqual([
      {
        file_path: "src/z.ts",
        line_start: 1,
        line_end: 20,
        another_file_path: "src/a.ts",
        another_line_start: 1,
        another_line_end: 20,
        copied_tokens: 20,
        block_hash: HASH,
      },
    ]);
  });

  it("treats different structure as not copied and same structure as copied", () => {
    const withMarkers: CloneStream = {
      filePath: "src/b.ts",
      tokens: block(10).flatMap((t) => ["/", t]),
      lines: block(10).flatMap((_, i) => [i + 1, i + 1]),
    };
    expect(
      run(
        [stream("src/a.ts", block(10))],
        [stream("src/a.ts", block(10)), withMarkers],
        allAdded(withMarkers),
      ),
    ).toEqual([]);
    const plain = stream("src/b.ts", block(10));
    const rows = run(
      [stream("src/a.ts", block(10))],
      [stream("src/a.ts", block(10)), plain],
      allAdded(plain),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.copied_tokens).toBe(10);
  });

  it("joins windows on one line into one block row", () => {
    const oneLine = (p: string): CloneStream => ({
      filePath: p,
      tokens: block(10),
      lines: block(10).map(() => 1),
    });
    const rows = run(
      [oneLine("src/a.ts")],
      [oneLine("src/a.ts"), oneLine("src/b.ts")],
      new Map([["src/b.ts", new Set([1])]]),
    );
    expect(rows).toEqual([
      {
        file_path: "src/b.ts",
        line_start: 1,
        line_end: 1,
        another_file_path: "src/a.ts",
        another_line_start: 1,
        another_line_end: 1,
        copied_tokens: 10,
        block_hash: HASH,
      },
    ]);
  });

  it("passes when an old copy's file is only touched", () => {
    const touched: CloneStream = {
      filePath: "src/a.ts",
      tokens: block(10),
      lines: block(10).map((_, i) => i + 101),
    };
    const rows = run(
      [stream("src/a.ts", block(10)), stream("src/b.ts", block(10))],
      [touched, stream("src/b.ts", block(10))],
      new Map(),
    );
    expect(rows).toEqual([]);
  });

  it("ignores copies shorter than minTokens", () => {
    expect(
      run(
        [stream("src/a.ts", block(3))],
        [stream("src/a.ts", block(3)), stream("src/b.ts", block(3))],
        allAdded(stream("src/b.ts", block(3))),
      ),
    ).toEqual([]);
  });

  it("gives two equal-length blocks between the same files different hashes", () => {
    const withMiddle = [
      ...block(20, "x"),
      ...block(20, "z"),
      ...block(20, "y"),
    ];
    const pasted = [...block(20, "x"), ...block(20, "y")];
    const rows = run(
      [stream("src/a.ts", withMiddle)],
      [stream("src/a.ts", withMiddle), stream("src/b.ts", pasted)],
      allAdded(stream("src/b.ts", pasted)),
    );
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((r) => r.block_hash)).size).toBe(2);
    expect(new Set(rows.map((r) => r.copied_tokens))).toEqual(new Set([20]));
  });

  it("handles 50,000 identical windows in seconds", () => {
    const pattern = ["p0", "p1", "p2", "p3"];
    const generated = Array.from({ length: 50004 }, (_, i) => pattern[i % 4]!);
    const started = performance.now();
    const rows = run(
      [stream("src/a.ts", generated)],
      [stream("src/a.ts", generated), stream("src/b.ts", generated)],
      allAdded(stream("src/b.ts", generated)),
    );
    expect(performance.now() - started).toBeLessThan(10000);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      file_path: "src/b.ts",
      another_file_path: "src/a.ts",
      copied_tokens: 50004,
    });
  }, 30000);
});
