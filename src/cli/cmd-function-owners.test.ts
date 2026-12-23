import { describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { fixtureGitEnv } from "../test-helpers/git-env";
import { tempDirs } from "../test-helpers/temp-dirs";

const indexTs = join(import.meta.dir, "..", "index.ts");
const tempDir = tempDirs();

function project(files: Record<string, string>) {
  const root = tempDir("codemap-owners-");
  for (const [name, source] of Object.entries({
    "package.json": "{}\n",
    ...files,
  })) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), source);
  }
  const codemap = (...args: string[]): string => {
    const proc = Bun.spawnSync([process.execPath, indexTs, ...args], {
      cwd: root,
      env: { ...fixtureGitEnv(), CODEMAP_ROOT: root },
      stdout: "pipe",
      stderr: "pipe",
    });
    if (proc.exitCode !== 0) {
      throw new Error(`${args.join(" ")}: ${proc.stderr.toString()}`);
    }
    return proc.stdout.toString();
  };
  codemap("--full");
  const rows = (sql: string) =>
    JSON.parse(codemap("query", "--json", sql)) as Record<string, unknown>[];
  return { codemap, rows };
}

describe("a function in a class property", () => {
  const source = `export class Editor {
  private save = async (value: string[], retries = 1): Promise<void> => {
    if (retries) {
      for (const item of value) {
        leaf(item);
      }
    }
  };

  static make = function () {
    return leaf("made");
  };

  @logged run = () => {};

  count = 0;
  label: string = "editor";
}
`;

  it("has the symbol of a method", () => {
    const { rows } = project({ "src/editor.ts": source });
    expect(
      rows(`SELECT name, kind, signature, parent_name, param_count, is_async,
                   return_type, complexity, cognitive_complexity, nesting_depth,
                   body_line_count, body_hash IS NOT NULL AS hashed
            FROM symbols WHERE name = 'save'`),
    ).toEqual([
      {
        name: "save",
        kind: "method",
        signature: "private async save(value, retries): Promise<void>",
        parent_name: "Editor",
        param_count: 2,
        is_async: 1,
        return_type: "Promise<void>",
        complexity: 3,
        cognitive_complexity: 3,
        nesting_depth: 2,
        body_line_count: 7,
        hashed: 1,
      },
    ]);
    expect(
      rows(
        `SELECT name, kind, signature FROM symbols
         WHERE parent_name = 'Editor' ORDER BY line_start`,
      ),
    ).toMatchObject([
      { name: "save", kind: "method" },
      { name: "make", kind: "method", signature: "static make()" },
      { name: "run", kind: "method" },
      { name: "count", kind: "property", signature: "count" },
      { name: "label", kind: "property", signature: "label: string" },
    ]);
  });

  it("is in the rankings of functions, and keeps its callers and decorator", () => {
    const { codemap, rows } = project({ "src/editor.ts": source });
    const ranked = JSON.parse(
      codemap(
        "query",
        "--json",
        "--recipe",
        "high-crap-score",
        "--params",
        "min_crap=10",
      ),
    ) as { name: string }[];
    expect(ranked.map((row) => row.name)).toContain("save");
    expect(codemap("impact", "leaf", "--direction", "up")).toContain(
      "called_by save",
    );
    expect(
      rows(`SELECT s.name, s.kind FROM decorators d
            JOIN symbols s ON s.id = d.target_symbol_id`),
    ).toEqual([{ name: "run", kind: "method" }]);
  });
});
