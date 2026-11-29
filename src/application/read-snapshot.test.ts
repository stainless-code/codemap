import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openCodemapDatabase } from "../sqlite-db";
import { readSnapshot } from "./read-snapshot";

let root: string;
let path: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "codemap-read-snapshot-"));
  path = join(root, "index.db");
  const writer = openCodemapDatabase(path);
  writer.run("CREATE TABLE edge (name TEXT)");
  writer.run("INSERT INTO edge (name) VALUES ('first')");
  writer.close();
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("readSnapshot", () => {
  it("keeps one snapshot while another connection commits", () => {
    const reader = openCodemapDatabase(path, true);
    const writer = openCodemapDatabase(path);
    try {
      const counts = readSnapshot(reader, () => {
        const before = reader
          .query<{ count: number }>("SELECT count(*) AS count FROM edge")
          .get();
        // Same process, same file, different connection: a commit here is the
        // incremental index run landing mid-walk.
        writer.run("INSERT INTO edge (name) VALUES ('second')");
        const during = reader
          .query<{ count: number }>("SELECT count(*) AS count FROM edge")
          .get();
        return { before: before?.count, during: during?.count };
      });
      expect(counts.before).toBe(1);
      expect(counts.during).toBe(1);
      const after = reader
        .query<{ count: number }>("SELECT count(*) AS count FROM edge")
        .get();
      expect(after?.count).toBe(2);
    } finally {
      reader.close();
      writer.close();
    }
  });

  it("runs the reader unchanged when there is no index handle", () => {
    expect(readSnapshot(undefined, () => "scan")).toBe("scan");
  });

  it("propagates a throwing reader and releases the transaction", () => {
    const reader = openCodemapDatabase(path, true);
    try {
      expect(() =>
        readSnapshot(reader, () => {
          throw new Error("frontier failed");
        }),
      ).toThrow("frontier failed");
      // The handle is still usable after the rolled-back transaction.
      expect(
        reader
          .query<{ count: number }>("SELECT count(*) AS count FROM edge")
          .get()?.count,
      ).toBe(1);
    } finally {
      reader.close();
    }
  });
});
