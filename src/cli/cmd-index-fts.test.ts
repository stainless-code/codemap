import { Database } from "bun:sqlite";
import { expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const indexTs = join(import.meta.dir, "..", "index.ts");

it("keeps one source_fts row per file, whichever run stores it", () => {
  const root = mkdtempSync(join(tmpdir(), "codemap-index-fts-"));
  const write = (path: string, text: string) =>
    writeFileSync(join(root, path), text);
  const index = (...args: string[]) => {
    const run = Bun.spawnSync(
      [process.execPath, indexTs, "--root", root, ...args],
      { stdin: "ignore", env: { ...process.env, CODEMAP_ROOT: undefined } },
    );
    expect(run.exitCode, run.stderr.toString()).toBe(0);
    const db = new Database(join(root, ".codemap", "index.db"));
    try {
      return db
        .query(
          "SELECT file_path, content FROM source_fts WHERE file_path LIKE '%.ts' ORDER BY file_path",
        )
        .values();
    } finally {
      db.close();
    }
  };
  try {
    mkdirSync(join(root, ".codemap"));
    write(join(".codemap", "config.json"), '{ "fts5": true }');
    write("a.ts", "export const a = 1;\n");
    write("b.ts", "export const b = 1;\n");
    const both = [
      ["a.ts", "export const a = 1;\n"],
      ["b.ts", "export const b = 1;\n"],
    ];
    expect(index("--full")).toEqual(both);
    expect(index("--full")).toEqual(both);

    write("a.ts", "export const a = 2;\n");
    write("c.ts", "export const c = 1;\n");
    rmSync(join(root, "b.ts"));
    const changed = [
      ["a.ts", "export const a = 2;\n"],
      ["c.ts", "export const c = 1;\n"],
    ];
    expect(index()).toEqual(changed);
    expect(index("--files", "a.ts", "c.ts", "a.ts")).toEqual(changed);
    expect(index("--files", "a.ts")).toEqual(changed);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
