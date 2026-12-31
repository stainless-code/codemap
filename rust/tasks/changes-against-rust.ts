import { mock } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import * as comments from "../../src/application/pr-comment-engine";
import * as handlers from "../../src/application/tool-handlers";
import type { ChangesArgs } from "../../src/application/tool-handlers";
import { giveToRust } from "./one-index";

/**
 * Tests that call `handleChanges` or `renderReports` get the answer of the Rust
 * program too. Load it after `against-rust.ts`.
 */
const program = resolve(
  process.env["CODEMAP_PROGRAM"] ??
    resolve(import.meta.dirname, "../target/fast/codemap"),
);

async function handleChanges(args: ChangesArgs, root: string) {
  const { base, limit, format } = args;
  const isJson = format === "json";
  giveToRust();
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

function renderReports(reports: readonly unknown[]) {
  giveToRust();
  const folder = mkdtempSync(join(tmpdir(), "codemap-reports-"));
  try {
    const files = reports.map((report, at) => {
      const file = join(folder, `${at}.json`);
      writeFileSync(file, JSON.stringify(report));
      return file;
    });
    const { stdout } = spawnSync(
      program,
      ["--root", folder, "pr-comment", "--json", ...files],
      { encoding: "utf8" },
    );
    const answer = JSON.parse(stdout);
    if (answer.error !== undefined) throw new Error(answer.error);
    return answer;
  } finally {
    rmSync(folder, { recursive: true });
  }
}

mock.module("../../src/application/pr-comment-engine", () => ({
  ...comments,
  renderReports,
  renderGateComment: (result: unknown) => renderReports([result]).markdown,
}));
