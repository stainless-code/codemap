import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { fixtureGitEnv } from "../test-helpers/git-env";

const indexTs = join(import.meta.dir, "..", "index.ts");

const source = `export function indexOf(arr: number[], val: number) {
  return arr.findIndex((item) => item === val);
}
export const double = (x: number) => {
  type Result = number;
  const twice: Result = x * 2;
  return twice;
};
export const never = (x: number) => {
  return x;
};
export const add = (a: number) => (b: number) => a + b;
const registry: Record<string, () => void> = {};
registry.save = () => {
  double(1);
};
`;

let root: string;

function codemap(...args: string[]): string {
  const proc = Bun.spawnSync([process.execPath, indexTs, ...args], {
    cwd: root,
    env: { ...fixtureGitEnv(), CODEMAP_ROOT: root },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(
      `${args.join(" ")}: ${proc.stdout.toString()}${proc.stderr.toString()}`,
    );
  }
  return proc.stdout.toString();
}

function coverageRows(): unknown[][] {
  const rows = JSON.parse(
    codemap(
      "query",
      "--json",
      "SELECT name, hit_statements, total_statements FROM coverage ORDER BY name",
    ),
  ) as Record<string, unknown>[];
  return rows.map((row) => Object.values(row));
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "codemap-owner-")));
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "package.json"), "{}\n");
  writeFileSync(join(root, "src", "a.ts"), source);
  codemap("--full");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("ingest-coverage gives each line to the function that contains it", () => {
  it("reads Istanbul JSON, leaving out the statement that creates a function", () => {
    const at = (line: number, column: number, endLine = line) => ({
      start: { line, column },
      end: { line: endLine, column: null },
    });
    const statements: [ReturnType<typeof at>, number][] = [
      [at(2, 2), 3],
      [at(2, 33), 3],
      [at(4, 22, 8), 1],
      [at(6, 24), 2],
      [at(7, 2), 2],
      [at(9, 21, 11), 1],
      [at(10, 2), 0],
      [at(12, 19), 1],
      [at(12, 34), 0],
      [at(12, 49), 0],
      [at(13, 49), 1],
      [at(14, 0, 16), 1],
      [at(15, 2), 0],
    ];
    const fn = (name: string, line: number, column: number, end: number) => ({
      name,
      decl: at(line, column),
      loc: at(line, column, end),
    });
    const functions = [
      fn("indexOf", 1, 16, 3),
      fn("(anonymous_1)", 2, 23, 2),
      fn("(anonymous_2)", 4, 22, 8),
      fn("(anonymous_3)", 9, 21, 11),
      fn("(anonymous_4)", 12, 19, 12),
      fn("(anonymous_5)", 12, 34, 12),
      fn("(anonymous_6)", 14, 16, 16),
    ];
    writeFileSync(
      join(root, "coverage.json"),
      JSON.stringify({
        "src/a.ts": {
          path: "src/a.ts",
          statementMap: Object.fromEntries(
            statements.map(([location], i) => [i, location]),
          ),
          s: Object.fromEntries(statements.map(([, hits], i) => [i, hits])),
          fnMap: Object.fromEntries(functions.map((f, i) => [i, f])),
        },
      }),
    );
    codemap("ingest-coverage", "coverage.json");

    expect(coverageRows()).toEqual([
      ["<module>", 5, 5],
      ["add", 0, 2],
      ["double", 2, 2],
      ["indexOf", 2, 2],
      ["never", 0, 1],
      ["save", 0, 1],
    ]);
    expect(
      JSON.parse(codemap("file", "src/a.ts")).coverage.measured_symbols,
    ).toBe(5);
  });

  it("reads LCOV, giving a never-called function no covered lines", () => {
    const calls = [
      [1, "indexOf", 3],
      [2, "(anonymous_1)", 3],
      [4, "(anonymous_2)", 2],
      [9, "(anonymous_3)", 0],
      [12, "(anonymous_4)", 0],
      [14, "(anonymous_6)", 0],
    ] as const;
    const lines = [
      [2, 3],
      [4, 1],
      [6, 2],
      [7, 2],
      [9, 1],
      [10, 0],
      [12, 1],
      [13, 1],
      [14, 1],
      [15, 0],
    ];
    writeFileSync(
      join(root, "lcov.info"),
      [
        "SF:src/a.ts",
        ...calls.map(([line, name]) => `FN:${line},${name}`),
        ...calls.map(([, name, count]) => `FNDA:${count},${name}`),
        ...lines.map(([line, hits]) => `DA:${line},${hits}`),
        "end_of_record",
        "",
      ].join("\n"),
    );
    codemap("ingest-coverage", "lcov.info");

    expect(coverageRows()).toEqual([
      ["<module>", 1, 1],
      ["add", 0, 1],
      ["double", 3, 3],
      ["indexOf", 1, 1],
      ["never", 0, 2],
      ["save", 0, 2],
    ]);
  });

  it("reads V8 runtime coverage", () => {
    const range = (from: string, to: string, count: number) => {
      const startOffset = source.indexOf(from);
      return {
        startOffset,
        endOffset: source.indexOf(to, startOffset) + to.length,
        count,
      };
    };
    const ranges = [
      // External: Node's type stripping appends a sourceURL comment to what it runs.
      { startOffset: 0, endOffset: source.length + 80, count: 1 },
      range("function indexOf", "\n}", 3),
      range("(item)", "val", 3),
      range("(x: number) => {\n  type", "\n}", 2),
      range("(x: number) => {\n  return", "\n}", 0),
      range("(a: number)", "a + b", 0),
      range("() => {\n  double", "\n}", 0),
    ];
    mkdirSync(join(root, "v8"));
    writeFileSync(
      join(root, "v8", "coverage-1-1-0.json"),
      JSON.stringify({
        result: [
          {
            scriptId: "1",
            url: pathToFileURL(join(root, "src", "a.ts")).href,
            functions: ranges.map((r) => ({
              functionName: "",
              isBlockCoverage: true,
              ranges: [r],
            })),
          },
        ],
      }),
    );
    codemap("ingest-coverage", "v8", "--runtime");

    expect(coverageRows()).toEqual([
      ["<module>", 1, 1],
      ["add", 0, 1],
      ["double", 5, 5],
      ["indexOf", 3, 3],
      ["never", 0, 3],
      ["save", 0, 3],
    ]);
  });
});
