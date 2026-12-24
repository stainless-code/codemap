import { afterEach, expect, it, spyOn } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolveCodemapConfig } from "../config";
import * as dbModule from "../db";
import { initCodemap } from "../runtime";
import { runGates } from "./gate-engine";
import { loadGateRecipes } from "./gate-source";

const ENTRY = join(import.meta.dir, "..", "index.ts");
let root: string | undefined;

afterEach(() => {
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

it("reads gate rows and file hashes from one snapshot", async () => {
  root = mkdtempSync(join(tmpdir(), "codemap-gate-snapshot-"));
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "package.json"), '{"name":"x"}\n');
  writeFileSync(join(root, "src", "a.ts"), "export const alpha = 1;\n");
  const indexed = Bun.spawnSync(
    [process.execPath, ENTRY, "--root", root, "--full"],
    { env: { ...process.env } },
  );
  expect(indexed.exitCode).toBe(0);
  initCodemap(resolveCodemapConfig(root, { autoIndex: false }));

  const limits = {
    recipes: loadGateRecipes([], root),
    gates: [
      {
        name: "g",
        sql: "SELECT name, file_path FROM symbols",
        scope: "all" as const,
        level: "error" as const,
      },
    ],
  };
  const before = await runGates(limits, root);

  const realOpen = dbModule.openReadonlyDb;
  let opened = 0;
  const open = spyOn(dbModule, "openReadonlyDb").mockImplementation(() => {
    opened += 1;
    if (opened === 2) {
      const writer = dbModule.openDb();
      writer.run("UPDATE files SET content_hash = 'changed'");
      dbModule.closeDb(writer);
    }
    return realOpen();
  });
  try {
    const during = await runGates(limits, root);
    expect(during.gates[0]!.rows).toEqual(before.gates[0]!.rows);
    expect(opened).toBe(1);
  } finally {
    open.mockRestore();
  }
});

it("refuses a missing index by name even for a query that needs no tables", () => {
  root = mkdtempSync(join(tmpdir(), "codemap-gate-noindex-"));
  mkdirSync(join(root, ".codemap"));
  writeFileSync(join(root, "package.json"), '{"name":"x"}\n');
  writeFileSync(
    join(root, ".codemap", "config.json"),
    JSON.stringify({
      autoIndex: false,
      gates: [
        {
          name: "g",
          sql: "SELECT 'a.ts' AS file_path",
          scope: "all",
          level: "error",
          max: 1,
        },
      ],
    }),
  );
  const run = Bun.spawnSync(
    [process.execPath, ENTRY, "--root", root, "gate", "--json"],
    { env: { ...process.env } },
  );
  expect(run.exitCode, run.stderr.toString()).toBe(1);
  const result = JSON.parse(run.stdout.toString());
  expect(result.error).toContain("codemap gate: no index");
  expect(result.error).toContain("codemap --full");
  expect(result.error).toContain("autoIndex");
  expect(result.status).toBeUndefined();
});
