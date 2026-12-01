import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";

import {
  createSchema,
  insertCloneGroups,
  insertCloneInstances,
  insertFile,
} from "../db";
import type { CodemapDatabase } from "../db";
import { openCodemapDatabase } from "../sqlite-db";

function recipeDb(): { db: CodemapDatabase } {
  const db = openCodemapDatabase(":memory:");
  createSchema(db);
  return { db };
}

/**
 * `clone_instances.file_path` references `files(path)`, so the fixtures need
 * one `files` row per path before instances can be inserted.
 */
function seedFiles(db: CodemapDatabase, paths: readonly string[]): void {
  for (const path of paths) {
    insertFile(db, {
      path,
      content_hash: "h",
      size: 1,
      line_count: 1,
      language: "ts",
      last_modified: 0,
      indexed_at: 0,
    });
  }
}

function recipeSql(): string {
  return readFileSync(
    new URL("../../templates/recipes/clones.sql", import.meta.url),
    "utf8",
  );
}

interface RecipeRow {
  group_id: number;
  mode: string;
  token_length: number;
  instance_count: number;
  file_path: string;
  line_start: number;
  line_end: number;
}

function runRecipe(
  db: CodemapDatabase,
  minTokens: number,
  minCount: number,
  pathPrefix: string,
): RecipeRow[] {
  return db.query<RecipeRow>(recipeSql()).all(minTokens, minCount, pathPrefix);
}

describe("clones recipe SQL", () => {
  it("treats path_prefix as a literal prefix, not a LIKE pattern (item 8)", () => {
    const { db } = recipeDb();
    try {
      seedFiles(db, [
        "src/a_b/c.ts",
        "src/aXb/c.ts",
        "src/p%q.ts",
        "src/pXq.ts",
      ]);
      insertCloneGroups(db, [
        { id: 1, mode: "strict", token_length: 50, instance_count: 2 },
        { id: 2, mode: "strict", token_length: 50, instance_count: 2 },
      ]);
      insertCloneInstances(db, [
        {
          group_id: 1,
          file_path: "src/a_b/c.ts",
          line_start: 1,
          line_end: 2,
          token_start: 0,
          token_length: 50,
        },
        {
          group_id: 1,
          file_path: "src/aXb/c.ts",
          line_start: 1,
          line_end: 2,
          token_start: 0,
          token_length: 50,
        },
        {
          group_id: 2,
          file_path: "src/p%q.ts",
          line_start: 1,
          line_end: 2,
          token_start: 0,
          token_length: 50,
        },
        {
          group_id: 2,
          file_path: "src/pXq.ts",
          line_start: 1,
          line_end: 2,
          token_start: 0,
          token_length: 50,
        },
      ]);

      // `_` and `%` must not act as LIKE wildcards in the prefix.
      expect(runRecipe(db, 40, 1, "src/a_b/").map((r) => r.file_path)).toEqual([
        "src/a_b/c.ts",
      ]);
      expect(runRecipe(db, 40, 1, "src/p%q").map((r) => r.file_path)).toEqual([
        "src/p%q.ts",
      ]);
    } finally {
      db.close();
    }
  });

  it("limits by group so a group is never cut mid-way (item 9)", () => {
    const { db } = recipeDb();
    try {
      const groupCount = 27;
      seedFiles(
        db,
        Array.from({ length: groupCount }, (_, i) => [
          `src/g${i + 1}-a.ts`,
          `src/g${i + 1}-b.ts`,
        ]).flat(),
      );
      insertCloneGroups(
        db,
        Array.from({ length: groupCount }, (_, i) => ({
          id: i + 1,
          mode: "strict",
          token_length: 50,
          instance_count: 2,
        })),
      );
      insertCloneInstances(
        db,
        Array.from({ length: groupCount }, (_, i) => i + 1).flatMap((id) => [
          {
            group_id: id,
            file_path: `src/g${id}-a.ts`,
            line_start: 1,
            line_end: 2,
            token_start: 0,
            token_length: 50,
          },
          {
            group_id: id,
            file_path: `src/g${id}-b.ts`,
            line_start: 1,
            line_end: 2,
            token_start: 0,
            token_length: 50,
          },
        ]),
      );

      // 27 groups x 2 instances = 54 flattened rows > 50-row legacy cap. The
      // cap must apply to groups (all 27 complete), not to flattened rows.
      const rows = runRecipe(db, 40, 2, "");
      expect(rows).toHaveLength(54);
      expect(new Set(rows.map((r) => r.group_id)).size).toBe(27);
      for (const row of rows) expect(row.instance_count).toBe(2);
    } finally {
      db.close();
    }
  });
});
