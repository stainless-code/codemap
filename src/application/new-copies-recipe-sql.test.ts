import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";

import { createSchema, insertFile, upsertCloneTokenStream } from "../db";
import type { CodemapDatabase } from "../db";
import { openCodemapDatabase } from "../sqlite-db";
import type { CloneStream } from "./clone-detection";
import { computeNewCopies } from "./new-copies";
import type { NewCopyRow } from "./new-copies";

function recipeDb(): CodemapDatabase {
  const db = openCodemapDatabase(":memory:");
  createSchema(db);
  return db;
}

function seed(
  db: CodemapDatabase,
  filePath: string,
  tokens: readonly string[],
  lines?: readonly number[],
): CloneStream {
  insertFile(db, {
    path: filePath,
    content_hash: `hash-${filePath}`,
    size: 1,
    line_count: 1,
    language: "ts",
    last_modified: 0,
    indexed_at: 0,
  });
  const streamLines = lines ?? tokens.map((_, i) => i + 1);
  upsertCloneTokenStream(db, `hash-${filePath}`, "strict", tokens, streamLines);
  return { filePath, tokens, lines: streamLines };
}

function recipeSql(): string {
  return readFileSync(
    new URL("../../templates/recipes/new-copies.sql", import.meta.url),
    "utf8",
  );
}

const block = Array.from({ length: 12 }, (_, i) => `tok${i}`);

describe("new-copies recipe SQL", () => {
  it("matches computeNewCopies with an empty base on the same streams", () => {
    const db = recipeDb();
    const a = seed(db, "src/a.ts", block);
    const b = seed(db, "src/b.ts", block);
    const expected = computeNewCopies({
      baseStreams: [],
      headStreams: () => [a, b],
      changedFiles: new Set(["src/a.ts", "src/b.ts"]),
      minTokens: 4,
    });
    const rows = db.query<NewCopyRow>(recipeSql()).all(4);
    expect(rows).toEqual(expected);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0]).toMatchObject({
      file_path: "src/a.ts",
      another_file_path: "src/b.ts",
    });
    db.close();
  });

  it("respects min_tokens above the block size", () => {
    const db = recipeDb();
    seed(db, "src/a.ts", block);
    seed(db, "src/b.ts", block);
    expect(db.query(recipeSql()).all(20)).toEqual([]);
    db.close();
  });

  it("skips structure markers when forming windows", () => {
    const db = recipeDb();
    seed(db, "src/a.ts", block);
    const marked = block.flatMap((t) => ["/", t]);
    seed(
      db,
      "src/b.ts",
      marked,
      marked.map((_, i) => Math.floor(i / 2) + 1),
    );
    const rows = db.query<NewCopyRow>(recipeSql()).all(4);
    expect(rows.some((r) => r.file_path === "src/b.ts")).toBe(true);
    db.close();
  });
});
