import { describe, expect, it } from "bun:test";

import type { CloneStream } from "./clone-detection";
import { computeNewCopies } from "./new-copies";

function stream(filePath: string, tokens: readonly string[]): CloneStream {
  return { filePath, tokens, lines: tokens.map((_, i) => i + 1) };
}

function block(n: number, prefix = "t"): string[] {
  return Array.from({ length: n }, (_, i) => `${prefix}${i}`);
}

function run(
  base: readonly CloneStream[],
  head: readonly CloneStream[],
  changed: readonly string[],
  minTokens = 4,
) {
  return computeNewCopies({
    baseStreams: base,
    headStreams: head,
    changedFiles: new Set(changed),
    minTokens,
  });
}

describe("computeNewCopies", () => {
  it("fails a first copy and names the new file with the other copy's place", () => {
    const rows = run(
      [stream("src/a.ts", block(10))],
      [stream("src/a.ts", block(10)), stream("src/b.ts", block(10))],
      ["src/b.ts"],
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
      },
    ]);
  });

  it("fails a third copy in the changed file only", () => {
    const rows = run(
      [stream("src/a.ts", block(10)), stream("src/m.ts", block(10))],
      [
        stream("src/a.ts", block(10)),
        stream("src/m.ts", block(10)),
        stream("src/z.ts", block(10)),
      ],
      ["src/z.ts"],
    );
    expect(rows).toEqual([
      {
        file_path: "src/z.ts",
        line_start: 1,
        line_end: 10,
        another_file_path: "src/a.ts",
        another_line_start: 1,
        another_line_end: 10,
        copied_tokens: 10,
      },
    ]);
  });

  it("fails a copy that gets longer and names the file that grew", () => {
    const rows = run(
      [stream("src/a.ts", block(20)), stream("src/b.ts", block(12))],
      [stream("src/a.ts", block(20)), stream("src/b.ts", block(20))],
      ["src/b.ts"],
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
      },
    ]);
  });

  it("splits a copy with one changed token in the middle into two blocks", () => {
    const changedCopy = block(20);
    changedCopy[10] = "changed-token";
    const rows = run(
      [stream("src/a.ts", block(20))],
      [stream("src/a.ts", block(20)), stream("src/b.ts", changedCopy)],
      ["src/b.ts"],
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
      },
      {
        file_path: "src/b.ts",
        line_start: 12,
        line_end: 20,
        another_file_path: "src/a.ts",
        another_line_start: 12,
        another_line_end: 20,
        copied_tokens: 9,
      },
    ]);
  });

  it("passes a renamed file holding an old copy", () => {
    const rows = run(
      [stream("src/a.ts", block(10)), stream("src/old.ts", block(10))],
      [stream("src/a.ts", block(10)), stream("src/new.ts", block(10))],
      ["src/new.ts", "src/old.ts"],
    );
    expect(rows).toEqual([]);
  });

  it("passes a bug fix inside one copy", () => {
    const fixed = block(20);
    fixed[10] = "fixed-token";
    const rows = run(
      [stream("src/a.ts", block(20)), stream("src/b.ts", block(20))],
      [stream("src/a.ts", block(20)), stream("src/b.ts", fixed)],
      ["src/b.ts"],
    );
    expect(rows).toEqual([]);
  });

  it("passes a shorter copy and a removed copy", () => {
    const base = [stream("src/a.ts", block(20)), stream("src/b.ts", block(20))];
    expect(
      run(
        base,
        [stream("src/a.ts", block(20)), stream("src/b.ts", block(9))],
        ["src/b.ts"],
      ),
    ).toEqual([]);
    expect(run(base, [stream("src/a.ts", block(20))], ["src/b.ts"])).toEqual(
      [],
    );
  });

  it("passes lines that only move within a file", () => {
    const moved = [...block(20).slice(10), ...block(20).slice(0, 10)];
    const rows = run(
      [stream("src/a.ts", block(20)), stream("src/b.ts", block(20))],
      [stream("src/a.ts", block(20)), stream("src/b.ts", moved)],
      ["src/b.ts"],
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
      ["src/a.ts", "src/b.ts"],
    );
    expect(rows).toEqual([]);
  });

  it("passes two files swapping their content", () => {
    const rows = run(
      [stream("src/x.ts", block(12, "p")), stream("src/y.ts", block(12, "q"))],
      [stream("src/x.ts", block(12, "q")), stream("src/y.ts", block(12, "p"))],
      ["src/x.ts", "src/y.ts"],
    );
    expect(rows).toEqual([]);
  });

  it("fails a second copy inside the same file at the new occurrence", () => {
    const rows = run(
      [stream("src/a.ts", block(10))],
      [stream("src/a.ts", [...block(10), ...block(10)])],
      ["src/a.ts"],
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
      },
    ]);
  });

  it("passes an unchanged repeated table and fails when it grows by a row", () => {
    const period = block(6);
    const table = (rowsCount: number) =>
      stream(
        "src/t.ts",
        Array.from({ length: rowsCount }, () => period).flat(),
      );
    expect(run([table(5)], [table(5)], ["src/t.ts"])).toEqual([]);
    const grown = run([table(5)], [table(6)], ["src/t.ts"]);
    expect(grown).toHaveLength(2);
    expect(new Set(grown.map((r) => r.file_path))).toEqual(
      new Set(["src/t.ts"]),
    );
    expect(new Set(grown.map((r) => r.copied_tokens))).toEqual(new Set([6]));
  });

  it("prefers a new file over a cosmetically touched old copy", () => {
    const touched: CloneStream = {
      filePath: "src/a.ts",
      tokens: block(10),
      lines: block(10).map((_, i) => i + 101),
    };
    const rows = run(
      [stream("src/a.ts", block(10)), stream("src/m.ts", block(10))],
      [touched, stream("src/m.ts", block(10)), stream("src/z.ts", block(10))],
      ["src/a.ts", "src/z.ts"],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.file_path).toBe("src/z.ts");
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
      ["src/a.ts"],
    );
    expect(rows).toEqual([]);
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
      ["src/b.ts"],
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
      },
    ]);
  });

  it("ignores copies shorter than minTokens and structure markers", () => {
    expect(
      run(
        [stream("src/a.ts", block(3))],
        [stream("src/a.ts", block(3)), stream("src/b.ts", block(3))],
        ["src/b.ts"],
      ),
    ).toEqual([]);
    const withMarkers: CloneStream = {
      filePath: "src/b.ts",
      tokens: block(10).flatMap((t) => ["/", t]),
      lines: block(10).flatMap((_, i) => [i + 1, i + 1]),
    };
    const rows = run(
      [stream("src/a.ts", block(10))],
      [stream("src/a.ts", block(10)), withMarkers],
      ["src/b.ts"],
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
      },
    ]);
  });
});
