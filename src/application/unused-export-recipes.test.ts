import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("unused-export recipes", () => {
  const root = mkdtempSync(
    join(realpathSync(tmpdir()), "codemap-unused-exports-"),
  );
  const cli = join(import.meta.dir, "../index.ts");

  function run(...args: string[]) {
    const result = spawnSync(process.execPath, [cli, "--root", root, ...args], {
      encoding: "utf8",
    });
    expect(result.status, result.stderr || result.stdout).toBe(0);
    return result.stdout;
  }

  beforeAll(() => {
    const sources = {
      "namespace.ts": `export interface ViaNamespace { field: string }
export interface AlsoInNamespace { field: string }`,
      "alias.ts": "export interface ViaAlias { field: string }",
      "homonym.ts": "export interface ViaAlias { field: number }",
      "origin.ts": `export interface ViaStar { field: string }
export interface ViaNamed { field: string }
export interface Unused { field: string }`,
      "star.ts": 'export * from "./origin";',
      "named.ts": 'export type { ViaNamed as Renamed } from "./star";',
      "namespace-barrel.ts":
        'export type { ViaBarrelNamespace } from "./namespace-origin";',
      "namespace-origin.ts":
        "export interface ViaBarrelNamespace { field: string }",
      "consumer.ts": `import type * as N from "./namespace";
import type { ViaAlias as Alias } from "./alias";
import type { ViaStar as Star } from "./star";
import type { Renamed as Named } from "./named";
import type * as B from "./namespace-barrel";
type Used = [N.ViaNamespace, Alias, Star, Named, B.ViaBarrelNamespace];`,
    };
    for (const [file, source] of Object.entries(sources)) {
      writeFileSync(join(root, file), source + "\n");
    }
    expect(run("--full")).not.toContain("parse failures");
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it.each([
    ["unimported-exports", "name"],
    ["unused-type-members", "owner_type"],
  ])(
    "%s reports only exports without a resolved consumer",
    (recipe, nameKey) => {
      const rows: Record<string, string>[] = JSON.parse(
        run("query", "--recipe", recipe, "--json"),
      );
      expect(rows.map((row) => [row.file_path, row[nameKey]])).toEqual([
        ["homonym.ts", "ViaAlias"],
        ["origin.ts", "Unused"],
      ]);
    },
  );
});
