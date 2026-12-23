import { beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { tempDirs } from "../test-helpers/temp-dirs";

const CLI = join(import.meta.dir, "..", "index.ts");

setDefaultTimeout(60_000);

const SOURCE = `export const typed: Record<string, number> = {};
export let definite!: string;
export function f(plain: string, opt?: number, dflt: string = "x") {
  return plain + opt + dflt;
}
export class C {
  constructor(private readonly prop?) {}
  m(@Dec() decorated: string) { return decorated; }
}
export const wide: {
  a: string;
} = { a: "" };
export function g() {
  try {} catch (err: unknown) { return err; }
}
`;

const tempDir = tempDirs();
let root: string;

function rows<T>(...args: string[]): T[] {
  const proc = Bun.spawnSync(
    [process.execPath, CLI, "--root", root, "query", "--json", ...args],
    { env: process.env },
  );
  expect(proc.stderr.toString() + proc.exitCode).toEndWith("0");
  return JSON.parse(proc.stdout.toString()) as T[];
}

interface Range {
  name: string;
  line: number;
  start: number;
  end: number;
}

const text = ({ line, start, end }: Range) =>
  SOURCE.split("\n")[line - 1]!.slice(start, end);

beforeAll(() => {
  root = tempDir("codemap-name-columns-");
  writeFileSync(join(root, "a.ts"), SOURCE);
  const proc = Bun.spawnSync(
    [process.execPath, CLI, "--root", root, "--full"],
    {
      env: process.env,
    },
  );
  expect(proc.exitCode).toBe(0);
});

describe("the column range of a declared name", () => {
  it.each([
    [
      "symbols",
      "SELECT name, line_start AS line, name_column_start AS start, name_column_end AS end FROM symbols",
    ],
    [
      "function_params",
      "SELECT name, line_start AS line, column_start AS start, column_end AS end FROM function_params",
    ],
    [
      "references",
      'SELECT name, line_start AS line, column_start AS start, column_end AS end FROM "references"',
    ],
  ])("covers the name alone in %s", (_, sql) => {
    const found = rows<Range>(sql);
    expect(found.length).toBeGreaterThan(3);
    expect(found.map(text)).toEqual(found.map((row) => row.name));
  });

  it("keeps the types when find-references ranges are edited", () => {
    const uses = rows<{
      line_start: number;
      column_start: number;
      column_end: number;
    }>("-r", "find-references", "--params", "name=plain");
    const lines = SOURCE.split("\n");
    for (const use of uses.toReversed()) {
      const line = lines[use.line_start - 1]!;
      lines[use.line_start - 1] =
        line.slice(0, use.column_start) + "word" + line.slice(use.column_end);
    }
    expect(lines.join("\n")).toBe(SOURCE.replaceAll("plain", "word"));
  });
});
