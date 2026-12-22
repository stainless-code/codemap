import { afterEach, expect, it, spyOn } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolveCodemapConfig } from "../config";
import { closeDb, openDb } from "../db";
import { initCodemap } from "../runtime";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";
import { buildContextEnvelope } from "./context-engine";
import { indexFiles } from "./index-engine";
import {
  formatIndexFreshnessMcpBlock,
  mergeIndexFreshnessIntoJsonPayload,
} from "./index-freshness";
import { computeIndexFreshness } from "./index-freshness";

installCodemapTestTeardown();
let root: string;
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

it("persists syntax errors, warns, and clears errors after an incremental fix", async () => {
  root = mkdtempSync(join(tmpdir(), "codemap-parse-errors-"));
  initCodemap(resolveCodemapConfig(root, undefined));
  writeFileSync(join(root, "broken.ts"), "export const broken = ;\n");
  const db = openDb();
  const stderr = spyOn(console, "error").mockImplementation(() => {});
  try {
    await indexFiles(db, ["broken.ts"], true, undefined, {
      quiet: true,
      commit: "test",
    });
    expect(
      db
        .query("SELECT file_path, line, column, message FROM parse_errors")
        .all(),
    ).toEqual([
      expect.objectContaining({
        file_path: "broken.ts",
        line: 1,
        column: expect.any(Number),
        message: expect.any(String),
      }),
    ]);
    expect(stderr.mock.calls.flat().join("\n")).toContain(
      "1 file(s) with parse errors: broken.ts",
    );
    const envelope = buildContextEnvelope(db, root, {
      compact: true,
      intent: null,
    });
    expect(envelope.index_freshness.parse_error_files).toBe(1);
    expect(
      JSON.parse(
        formatIndexFreshnessMcpBlock(envelope.index_freshness).split("\n")[1],
      ).parse_error_files,
    ).toBe(1);
    expect(
      mergeIndexFreshnessIntoJsonPayload(envelope, envelope.index_freshness),
    ).toBe(envelope);
    expect(computeIndexFreshness(db).parse_error_files).toBe(1);
    writeFileSync(join(root, "broken.ts"), "export const fixed = 1;\n");
    stderr.mockClear();
    await indexFiles(db, ["broken.ts"], false, undefined, {
      quiet: true,
      commit: "test",
    });
    expect(db.query("SELECT * FROM parse_errors").all()).toEqual([]);
    expect(computeIndexFreshness(db).parse_error_files).toBe(0);
    expect(stderr.mock.calls.flat().join("\n")).not.toContain("parse errors");
  } finally {
    stderr.mockRestore();
    closeDb(db);
  }
});

it("a file that vanished before reading is not a parse error", async () => {
  root = mkdtempSync(join(tmpdir(), "codemap-parse-errors-"));
  initCodemap(resolveCodemapConfig(root, undefined));
  const db = openDb();
  const stderr = spyOn(console, "error").mockImplementation(() => {});
  try {
    await indexFiles(db, ["gone.js"], true, undefined, {
      quiet: true,
      commit: "test",
    });
    expect(db.query("SELECT file_path FROM parse_errors").all()).toEqual([]);
    expect(stderr.mock.calls.flat().join("\n")).not.toContain(
      "Parse error in gone.js",
    );
  } finally {
    stderr.mockRestore();
  }
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "an unreadable file lands in parse_errors with the reason and heals",
  async () => {
    root = mkdtempSync(join(tmpdir(), "codemap-parse-errors-"));
    initCodemap(resolveCodemapConfig(root, undefined));
    const locked = join(root, "locked.js");
    writeFileSync(locked, "export const secret = 1;\n");
    chmodSync(locked, 0o000);
    const db = openDb();
    const stderr = spyOn(console, "error").mockImplementation(() => {});
    try {
      await indexFiles(db, ["locked.js"], true, undefined, {
        quiet: true,
        commit: "test",
      });
      const rows = db
        .query("SELECT file_path, message FROM parse_errors")
        .all() as { file_path: string; message: string }[];
      expect(rows).toHaveLength(1);
      expect(rows[0]?.file_path).toBe("locked.js");
      expect(rows[0]?.message.toLowerCase()).toContain("permission denied");
      expect(stderr.mock.calls.flat().join("\n")).toContain(
        "1 file(s) with parse errors: locked.js",
      );
      chmodSync(locked, 0o644);
      await indexFiles(db, ["locked.js"], true, undefined, {
        quiet: true,
        commit: "test",
      });
      expect(db.query("SELECT file_path FROM parse_errors").all()).toEqual([]);
      const syms = db
        .query("SELECT name FROM symbols WHERE file_path = 'locked.js'")
        .all() as { name: string }[];
      expect(syms.some((s) => s.name === "secret")).toBe(true);
    } finally {
      chmodSync(locked, 0o644);
      stderr.mockRestore();
    }
  },
);
