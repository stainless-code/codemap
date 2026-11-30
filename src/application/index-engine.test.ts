import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";

installCodemapTestTeardown();

import { resolveCodemapConfig } from "../config";
import { closeDb, createTables, openDb } from "../db";
import { initCodemap } from "../runtime";
import { gitSpawnEnv } from "./audit-worktree";
import { listGitTrackedFiles, printQueryResult } from "./index-engine";
import { executeQuery } from "./query-engine";

let benchDir: string;

beforeEach(() => {
  benchDir = mkdtempSync(join(tmpdir(), "index-engine-query-"));
  mkdirSync(join(benchDir, "src"), { recursive: true });
  writeFileSync(join(benchDir, "src", "a.ts"), "export const A = 1;\n");
  initCodemap(resolveCodemapConfig(benchDir, undefined));
  const db = openDb();
  try {
    createTables(db);
    db.run(
      "INSERT INTO files (path, content_hash, size, line_count, language, last_modified, indexed_at) VALUES ('src/a.ts', 'h1', 10, 1, 'typescript', 1, 1), ('src/b.ts', 'h2', 10, 1, 'typescript', 1, 1), ('docs/c.md', 'h3', 5, 1, 'markdown', 1, 1)",
    );
  } finally {
    closeDb(db);
  }
});

afterEach(() => {
  rmSync(benchDir, { recursive: true, force: true });
});

describe("printQueryResult", () => {
  it("rejects DML — read-only enforcement via PRAGMA query_only", () => {
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      const code = printQueryResult(
        "DELETE FROM files WHERE language='markdown'",
        { json: true },
      );
      expect(code).toBe(1);
      expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({
        error: expect.any(String),
      });

      const after = executeQuery({
        sql: "SELECT COUNT(*) AS n FROM files WHERE language='markdown'",
        root: benchDir,
      });
      expect(after).toEqual([{ n: 1 }]);
    } finally {
      log.mockRestore();
    }
  });

  it("rejects DDL — DROP TABLE blocked by query_only", () => {
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      const code = printQueryResult("DROP TABLE files", { json: true });
      expect(code).toBe(1);
      expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({
        error: expect.any(String),
      });

      const after = executeQuery({
        sql: "SELECT COUNT(*) AS n FROM files",
        root: benchDir,
      });
      expect(after).toEqual([{ n: 3 }]);
    } finally {
      log.mockRestore();
    }
  });

  it("returns SELECT rows on success", () => {
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      const code = printQueryResult("SELECT path FROM files ORDER BY path", {
        json: true,
      });
      expect(code).toBe(0);
      expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toEqual([
        { path: "docs/c.md" },
        { path: "src/a.ts" },
        { path: "src/b.ts" },
      ]);
    } finally {
      log.mockRestore();
    }
  });
});

describe("listGitTrackedFiles", () => {
  const git = (root: string, args: string[]) => {
    const r = spawnSync("git", args, { cwd: root, env: gitSpawnEnv() });
    if (r.status !== 0) {
      throw new Error(`git ${args.join(" ")}: ${r.stderr.toString().trim()}`);
    }
  };

  it("returns null instead of throwing when git ls-files fails", () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-tracked-files-"));
    try {
      git(root, ["init", "-q"]);
      writeFileSync(join(root, "a.txt"), "a\n");
      git(root, ["add", "a.txt"]);
      expect(listGitTrackedFiles(root)).toEqual(new Set(["a.txt"]));

      // A corrupt index is neither `ENOENT` nor the "not a git repository"
      // message: it must answer `null` so a legacy upgrade stops instead of
      // assuming the row is recomputable.
      writeFileSync(join(root, ".git", "index"), "GARBAGE");
      expect(listGitTrackedFiles(root)).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("ignores inherited GIT_* so it reads the project repository", () => {
    const root = mkdtempSync(join(tmpdir(), "codemap-tracked-env-"));
    const previous = process.env.GIT_DIR;
    try {
      git(root, ["init", "-q"]);
      writeFileSync(join(root, "a.txt"), "a\n");
      git(root, ["add", "a.txt"]);
      // Set by an outer git operation (e.g. a pre-commit hook); honoring it
      // would probe a different repository than the churn probes do.
      process.env.GIT_DIR = join(root, "elsewhere");
      expect(listGitTrackedFiles(root)).toEqual(new Set(["a.txt"]));
    } finally {
      if (previous === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = previous;
      rmSync(root, { recursive: true, force: true });
    }
  });
});
