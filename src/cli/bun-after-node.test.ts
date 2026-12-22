import { expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dist = join(import.meta.dir, "..", "..", "dist", "index.mjs");

it.skipIf(!existsSync(dist) || Bun.which("node") === null)(
  "Bun reads an index that Node wrote last",
  () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-bun-after-node-"));
    const run = (runtime: string, ...args: string[]) =>
      Bun.spawnSync([runtime, dist, "--root", root, ...args]);
    try {
      writeFileSync(join(root, "a.ts"), "export function foo() {}\n");
      expect(run("node", "--full").exitCode).toBe(0);
      expect(existsSync(join(root, ".codemap", "index.db-wal"))).toBe(false);

      const shown = run("bun", "show", "foo");
      expect(shown.stderr.toString()).toBe("");
      expect(shown.stdout.toString()).toContain("foo()");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  60_000,
);
