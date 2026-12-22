import { afterEach, expect, it, spyOn } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolveCodemapConfig } from "../config";
import { closeDb, openDb } from "../db";
import { configureResolver } from "../resolver";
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
    expect(stderr.mock.calls.flat().join("\n")).not.toContain(
      "could not be read",
    );
  } finally {
    stderr.mockRestore();
    closeDb(db);
  }
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "an unreadable file stays out of the index with one warning, then heals",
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
      expect(db.query("SELECT file_path FROM parse_errors").all()).toEqual([]);
      expect(
        db.query("SELECT path FROM files WHERE path = 'locked.js'").all(),
      ).toEqual([]);
      const errText = stderr.mock.calls.flat().join("\n");
      expect(errText).toContain(
        "Warning: 1 file(s) could not be read (permission denied): locked.js",
      );
      expect(errText).not.toContain(root);
      stderr.mockClear();
      chmodSync(locked, 0o644);
      configureResolver(root, null);
      await indexFiles(db, ["locked.js"], false, undefined, {
        quiet: true,
        commit: "test",
      });
      expect(stderr.mock.calls.flat().join("\n")).not.toContain(
        "could not be read",
      );
      const syms = db
        .query("SELECT name FROM symbols WHERE file_path = 'locked.js'")
        .all() as { name: string }[];
      expect(syms.some((s) => s.name === "secret")).toBe(true);
    } finally {
      chmodSync(locked, 0o644);
      stderr.mockRestore();
      closeDb(db);
    }
  },
);

it("a directory given for indexing is not reported as unreadable", async () => {
  root = mkdtempSync(join(tmpdir(), "codemap-parse-errors-"));
  initCodemap(resolveCodemapConfig(root, undefined));
  mkdirSync(join(root, "somedir"));
  const db = openDb();
  const stderr = spyOn(console, "error").mockImplementation(() => {});
  try {
    await indexFiles(db, ["somedir"], true, undefined, {
      quiet: true,
      commit: "test",
    });
    expect(db.query("SELECT file_path FROM parse_errors").all()).toEqual([]);
    expect(db.query("SELECT path FROM files").all()).toEqual([]);
    expect(stderr.mock.calls.flat().join("\n")).not.toContain(
      "could not be read",
    );
  } finally {
    stderr.mockRestore();
    closeDb(db);
  }
});
