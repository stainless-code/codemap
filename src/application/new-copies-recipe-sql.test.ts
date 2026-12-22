import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";

import {
  createSchema,
  insertCloneGroups,
  insertCloneInstances,
  insertFile,
  upsertCloneTokenStream,
} from "../db";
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

function seedFile(db: CodemapDatabase, filePath: string): void {
  insertFile(db, {
    path: filePath,
    content_hash: `hash-${filePath}`,
    size: 1,
    line_count: 1,
    language: "ts",
    last_modified: 0,
    indexed_at: 0,
  });
}

function seedStream(
  db: CodemapDatabase,
  filePath: string,
  tokens: readonly string[],
): CloneStream {
  seedFile(db, filePath);
  const lines = tokens.map((_, i) => i + 1);
  upsertCloneTokenStream(db, `hash-${filePath}`, "strict", tokens, lines);
  return { filePath, tokens, lines };
}

function seedGroup(
  db: CodemapDatabase,
  tokenLength: number,
  instances: readonly {
    filePath: string;
    lineStart: number;
    lineEnd: number;
    tokenStart: number;
  }[],
): void {
  insertCloneGroups(db, [
    {
      id: 1,
      mode: "strict",
      token_length: tokenLength,
      instance_count: instances.length,
    },
  ]);
  insertCloneInstances(
    db,
    instances.map((i) => ({
      group_id: 1,
      file_path: i.filePath,
      line_start: i.lineStart,
      line_end: i.lineEnd,
      token_start: i.tokenStart,
      token_length: tokenLength,
    })),
  );
}

function recipeSql(): string {
  return readFileSync(
    new URL("../../templates/recipes/new-copies.sql", import.meta.url),
    "utf8",
  );
}

const block = Array.from({ length: 12 }, (_, i) => `tok${i}`);

describe("new-copies recipe SQL", () => {
  it("matches computeNewCopies with an empty base on the same spans", () => {
    const db = recipeDb();
    const a = seedStream(db, "src/a.ts", block);
    const b = seedStream(db, "src/b.ts", block);
    seedGroup(db, 12, [
      { filePath: "src/a.ts", lineStart: 1, lineEnd: 12, tokenStart: 0 },
      { filePath: "src/b.ts", lineStart: 1, lineEnd: 12, tokenStart: 0 },
    ]);
    const expected = computeNewCopies({
      baseStreams: [],
      headStreams: [a, b],
      changedFiles: new Set(["src/a.ts", "src/b.ts"]),
      minTokens: 4,
    });
    const rows = db.query<NewCopyRow>(recipeSql()).all(4);
    expect(rows).toEqual(expected);
    expect(rows).toHaveLength(2);
    db.close();
  });

  it("respects min_tokens above the span length", () => {
    const db = recipeDb();
    seedFile(db, "src/a.ts");
    seedFile(db, "src/b.ts");
    seedGroup(db, 12, [
      { filePath: "src/a.ts", lineStart: 1, lineEnd: 12, tokenStart: 0 },
      { filePath: "src/b.ts", lineStart: 1, lineEnd: 12, tokenStart: 0 },
    ]);
    expect(db.query(recipeSql()).all(20)).toEqual([]);
    db.close();
  });

  it("points another copy in the same file at the other instance", () => {
    const db = recipeDb();
    seedFile(db, "src/a.ts");
    seedGroup(db, 12, [
      { filePath: "src/a.ts", lineStart: 1, lineEnd: 12, tokenStart: 0 },
      { filePath: "src/a.ts", lineStart: 21, lineEnd: 32, tokenStart: 20 },
    ]);
    const rows = db.query<NewCopyRow>(recipeSql()).all(4);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      file_path: "src/a.ts",
      another_file_path: "src/a.ts",
      another_line_start: 21,
      another_line_end: 32,
      copied_tokens: 12,
    });
    db.close();
  });
});
