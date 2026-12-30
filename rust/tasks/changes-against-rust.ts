import { mock } from "bun:test";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

import * as handlers from "../../src/application/tool-handlers";
import type { ChangesArgs } from "../../src/application/tool-handlers";

/**
 * Tests that ask `handleChanges` without a command get the answer of the Rust
 * program too. Load it after `against-rust.ts`.
 */
const program = resolve(
  process.env["CODEMAP_PROGRAM"] ??
    resolve(import.meta.dirname, "../target/fast/codemap"),
);

async function handleChanges(args: ChangesArgs, root: string) {
  const { base, limit, format } = args;
  const isJson = format === "json";
  const { status, stdout, stderr } = spawnSync(
    program,
    ["--root", root, "changes"].concat(
      base === undefined ? [] : ["--base", base],
      limit === undefined ? [] : ["--limit", String(limit)],
      isJson ? ["--json"] : [],
    ),
    { encoding: "utf8", maxBuffer: 2 ** 30 },
  );
  if (status !== 0) {
    const error = isJson ? JSON.parse(stdout).error : stderr.trim();
    return { ok: false, error };
  }
  const payload = isJson ? JSON.parse(stdout) : stdout.slice(0, -1);
  return { ok: true, format: isJson ? "json" : "markdown", payload };
}

mock.module("../../src/application/tool-handlers", () => ({
  ...handlers,
  handleChanges,
}));
