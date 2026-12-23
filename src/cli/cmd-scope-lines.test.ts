import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const indexTs = join(import.meta.dir, "..", "index.ts");

const SOURCE = [
  "export interface Shape<T> {",
  "  value: T;",
  "}",
  "type Pair<A> = [",
  "  A,",
  "  A,",
  "];",
  "export class Store {",
  "  run(items: string[]) {",
  "    items.forEach((item) => {",
  "      for (const c of item) {",
  "        void c;",
  "      }",
  "      for (const k in items) {",
  "        void k;",
  "      }",
  "    });",
  "    try {",
  "    } catch (error) {",
  "      void error;",
  "    }",
  "  }",
  "}",
  "",
  "const last = 1;",
  "",
].join("\n");

let root: string;

function codemap(...args: string[]): string {
  const proc = Bun.spawnSync([process.execPath, indexTs, ...args], {
    env: { ...process.env, CODEMAP_ROOT: root },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
  return proc.stdout.toString();
}

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "codemap-scope-lines-")));
  writeFileSync(join(root, "package.json"), "{}");
  writeFileSync(join(root, "a.ts"), SOURCE);
  codemap("--full");
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("scopes", () => {
  it("say which lines they span", () => {
    expect(
      JSON.parse(
        codemap(
          "query",
          "--json",
          "SELECT kind, line_start, line_end FROM scopes WHERE file_path = 'a.ts' ORDER BY local_id",
        ),
      ),
    ).toEqual(
      [
        ["module", 1, 25],
        ["interface", 1, 3],
        ["type-alias", 4, 7],
        ["class", 8, 23],
        ["method", 9, 22],
        ["arrow", 10, 17],
        ["for", 11, 13],
        ["for", 14, 16],
        ["catch", 19, 21],
      ].map(([kind, line_start, line_end]) => ({ kind, line_start, line_end })),
    );
  });
});
