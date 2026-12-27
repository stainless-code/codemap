import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { closeDb, createSchema, insertFile } from "../db";
import type { CodemapDatabase } from "../db";
import { openCodemapDatabase } from "../sqlite-db";
import { loadChurnFile, parseChurnJsonPayload } from "./churn-file";

describe("loadChurnFile", () => {
  const folder = mkdtempSync(join(tmpdir(), "codemap-churn-file-"));
  const projectRoot = join(folder, "project");
  const path = join(folder, "churn.json");
  let db: CodemapDatabase;

  const row = (file_path: string, commit_count: number) => ({
    file_path,
    commit_count,
    weighted_commits: 2.5,
  });
  const load = (content: string) => {
    writeFileSync(path, content);
    return loadChurnFile(db, { projectRoot, path });
  };
  const stored = () =>
    db
      .query(
        "SELECT file_path, commit_count FROM file_churn ORDER BY file_path",
      )
      .all();

  beforeEach(() => {
    db = openCodemapDatabase(":memory:");
    createSchema(db);
    for (const name of ["src/a.ts", "src/b.ts", "src/c.ts"]) {
      insertFile(db, {
        path: name,
        content_hash: name,
        size: 10,
        line_count: 1,
        language: "typescript",
        last_modified: 1,
        indexed_at: 1,
      });
    }
  });

  afterAll(() => {
    closeDb(db);
    rmSync(folder, { recursive: true, force: true });
  });

  it("stores every value of a row, and null for what the row doesn't have", () => {
    const full = {
      file_path: "src/a.ts",
      commit_count: 5,
      weighted_commits: 4.5,
      lines_added: 10,
      lines_removed: 2,
      last_commit_at: "2026-06-01T00:00:00Z",
      churn_trend: "stable",
      computed_at: "2026-06-10T00:00:00Z",
    };
    const short = {
      ...row("src/b.ts", 1),
      computed_at: "2026-06-10T00:00:00Z",
    };
    expect(load(JSON.stringify([full, short]))).toEqual({
      ok: true,
      loaded: 2,
    });
    expect(db.query("SELECT * FROM file_churn ORDER BY 1").all()).toEqual([
      { ...full, source: "config", commit_days: null },
      {
        ...short,
        lines_added: null,
        lines_removed: null,
        last_commit_at: null,
        churn_trend: null,
        source: "config",
        commit_days: null,
      },
    ]);
  });

  it("finds a file by its absolute, dotted or Windows path, and skips the others", () => {
    const rows = [
      row(join(projectRoot, "src/a.ts"), 1),
      row("./src/b.ts", 2),
      row("src\\c.ts", 3),
      row("../outside.ts", 4),
      row("src/a.ts", 5),
      row("src/not-indexed.ts", 6),
    ];
    expect(load(JSON.stringify(rows))).toEqual({ ok: true, loaded: 3 });
    expect(stored()).toEqual([
      { file_path: "src/a.ts", commit_count: 1 },
      { file_path: "src/b.ts", commit_count: 2 },
      { file_path: "src/c.ts", commit_count: 3 },
    ]);
  });

  it.each([
    ["[]", "at least one row"],
    ["SECRET, not JSON", "not valid JSON"],
    [JSON.stringify([row("other/c.ts", 2)]), "no rows for indexed files"],
    [JSON.stringify([row("../c.ts", 2)]), "outside the project root"],
    [JSON.stringify([row("a.ts", 1), row("a.ts", 2)]), "duplicate file_path"],
  ])("keeps the rows it has when the file is %s", (content, reason) => {
    load(JSON.stringify([row("src/a.ts", 42)]));
    const result = load(content);
    expect(result).toEqual({
      ok: false,
      error: expect.stringContaining(reason),
      ...(reason.startsWith("no rows") ? { cause: "no-indexed-rows" } : {}),
    });
    expect(JSON.stringify(result)).not.toContain("SECRET");
    expect(stored()).toEqual([{ file_path: "src/a.ts", commit_count: 42 }]);
  });

  it("rejects invalid churn_trend values", () => {
    expect(() =>
      parseChurnJsonPayload([
        { ...row("src/a.ts", 1), churn_trend: "spiking" },
      ]),
    ).toThrow(/churn_trend must be accelerating/);
  });
});
