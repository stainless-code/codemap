import { expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

it("keeps SQL and default recipe row keys stable across a function line shift and uses declared identity", () => {
  const root = mkdtempSync(join(tmpdir(), "codemap-row-keys-"));
  const entry = join(import.meta.dir, "..", "index.ts");
  const run = (...args: string[]) => {
    const result = Bun.spawnSync([
      process.execPath,
      entry,
      "--root",
      root,
      ...args,
    ]);
    expect(result.stderr.toString()).not.toContain("error:");
    expect(result.exitCode).toBe(0);
    return result.stdout.toString();
  };

  try {
    const recipes = join(root, ".codemap", "recipes");
    mkdirSync(recipes, { recursive: true });
    const sql =
      "SELECT file_path, name, line_start, line_end, name_column_start FROM symbols WHERE name = 'entry'";
    writeFileSync(join(recipes, "entry-symbol.sql"), sql);
    writeFileSync(join(recipes, "entry-by-name.sql"), sql);
    writeFileSync(
      join(recipes, "entry-by-name.md"),
      "---\nidentity:\n  - name\n---\nEntry symbol.\n",
    );

    const source = "export function entry() { return 1; }\n";
    const file = join(root, "entry.ts");
    writeFileSync(file, source);
    run("--full");
    const query = (...args: string[]) =>
      JSON.parse(run("query", "--json", "--with-row-keys", ...args));
    const original = query(sql);
    expect(original).toHaveLength(1);
    expect(JSON.parse(original[0].row_key)).toEqual({
      file_path: "entry.ts",
      name: "entry",
    });
    expect(query("--recipe", "entry-symbol")).toEqual(original);
    expect(JSON.parse(query("--recipe", "entry-by-name")[0].row_key)).toEqual({
      name: "entry",
    });
    expect(JSON.parse(run("query", "--json", sql))[0]).not.toHaveProperty(
      "row_key",
    );

    writeFileSync(file, `\n\n${source}`);
    run("--full");
    const moved = query(sql);
    expect(moved[0].line_start).toBe(original[0].line_start + 2);
    expect(moved[0].row_key).toBe(original[0].row_key);
    expect(query("--recipe", "entry-symbol")).toEqual(moved);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
