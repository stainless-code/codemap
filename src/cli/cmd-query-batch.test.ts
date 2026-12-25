import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

import { writeProjectFiles } from "../test-helpers/git-repo";
import { tempDirs } from "../test-helpers/temp-dirs";
import { parseQueryBatchInput, parseQueryBatchRest } from "./cmd-query-batch";

const tempDir = tempDirs();

describe("codemap query batch", () => {
  it("says once on stderr what is not measured", () => {
    const root = tempDir("codemap-batch-");
    writeProjectFiles(root, { "a.ts": "export const a = 1;\n" });
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      [
        join(import.meta.dir, "../index.ts"),
        "--root",
        root,
        "query",
        "batch",
        "--stdin",
        "--compact",
      ],
      {
        encoding: "utf8",
        input: JSON.stringify([
          "SELECT file_path FROM coverage",
          "SELECT name FROM coverage",
          "SELECT 1 FROM clone_groups",
          "SELECT path FROM files",
        ]),
      },
    );
    expect(status, stderr).toBe(0);
    expect(stdout).toBe('[[],[],[],[{"path":"a.ts"}]]\n');
    expect(
      stderr.split("\n").filter((line) => /No coverage|is off/.test(line)),
    ).toEqual([
      expect.stringMatching(/^No coverage data is loaded/),
      expect.stringMatching(/^Copied-code detection is off/),
    ]);
  });
});

describe("parseQueryBatchRest", () => {
  it("parses --stdin with batch flags", () => {
    expect(
      parseQueryBatchRest([
        "query",
        "batch",
        "--stdin",
        "--summary",
        "--changed-since",
        "HEAD",
        "--group-by",
        "directory",
        "--compact",
      ]),
    ).toEqual({
      kind: "run",
      stdin: true,
      filePath: undefined,
      summary: true,
      changedSince: "HEAD",
      groupBy: "directory",
      compact: true,
    });
  });

  it("parses --no-summary", () => {
    expect(
      parseQueryBatchRest(["query", "batch", "--stdin", "--no-summary"]),
    ).toEqual({
      kind: "run",
      stdin: true,
      filePath: undefined,
      summary: false,
      changedSince: undefined,
      groupBy: undefined,
      compact: false,
    });
  });
});

describe("parseQueryBatchInput", () => {
  it("rejects invalid top-level summary type", () => {
    const r = parseQueryBatchInput(
      { statements: ["SELECT 1"], summary: "yes" },
      {},
    );
    expect("error" in r).toBe(true);
  });

  it("rejects invalid group_by in JSON body", () => {
    const r = parseQueryBatchInput(
      { statements: ["SELECT 1"], group_by: "bogus" },
      {},
    );
    expect("error" in r).toBe(true);
  });

  it("accepts statements array shorthand", () => {
    const r = parseQueryBatchInput(["SELECT 1"], { summary: true });
    expect("error" in r).toBe(false);
    if (!("error" in r)) {
      expect(r.statements).toEqual(["SELECT 1"]);
      expect(r.summary).toBe(true);
    }
  });

  it("honors CLI --no-summary default", () => {
    const r = parseQueryBatchInput(["SELECT 1"], { summary: false });
    expect("error" in r).toBe(false);
    if (!("error" in r)) {
      expect(r.summary).toBe(false);
    }
  });
});
