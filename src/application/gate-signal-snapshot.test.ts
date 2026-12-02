import { afterEach, expect, it, spyOn } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolveCodemapConfig } from "../config";
import * as dbModule from "../db";
import { initCodemap } from "../runtime";
import { runGates } from "./gate-engine";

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

  const gates = [
    {
      name: "g",
      sql: "SELECT name, file_path FROM symbols",
      scope: "all" as const,
      level: "error" as const,
    },
  ];
  const before = await runGates(gates, root);

  // An indexer commits as soon as the gate's first read connection closes.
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
    const during = await runGates(gates, root);
    expect(during.gates[0]!.rows).toEqual(before.gates[0]!.rows);
    expect(opened).toBe(1);
  } finally {
    open.mockRestore();
  }
});
