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
  return db
    .query<RecipeRow>(recipeSql())
    .all(minTokens, minCount, pathPrefix, 0, 50);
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

  it("honours min_count: groups below it are excluded (round 2 item 2)", () => {
    const { db } = recipeDb();
    try {
      seedFiles(db, [
        "src/pair-a.ts",
        "src/pair-b.ts",
        "src/trio1-a.ts",
        "src/trio1-b.ts",
        "src/trio2-a.ts",
      ]);
      insertCloneGroups(db, [
        { id: 1, mode: "strict", token_length: 50, instance_count: 2 },
        { id: 2, mode: "strict", token_length: 50, instance_count: 3 },
      ]);
      insertCloneInstances(db, [
        {
          group_id: 1,
          file_path: "src/pair-a.ts",
          line_start: 1,
          line_end: 2,
          token_start: 0,
          token_length: 50,
        },
        {
          group_id: 1,
          file_path: "src/pair-b.ts",
          line_start: 1,
          line_end: 2,
          token_start: 0,
          token_length: 50,
        },
        {
          group_id: 2,
          file_path: "src/trio1-a.ts",
          line_start: 1,
          line_end: 2,
          token_start: 0,
          token_length: 50,
        },
        {
          group_id: 2,
          file_path: "src/trio1-b.ts",
          line_start: 1,
          line_end: 2,
          token_start: 0,
          token_length: 50,
        },
        {
          group_id: 2,
          file_path: "src/trio2-a.ts",
          line_start: 1,
          line_end: 2,
          token_start: 0,
          token_length: 50,
        },
      ]);

      // The default (2) returns both groups; min_count=3 returns only the
      // 3-instance group.
      const both = runRecipe(db, 40, 2, "");
      expect(both).toHaveLength(5);
      expect(new Set(both.map((r) => r.group_id))).toEqual(new Set([1, 2]));

      const trioOnly = runRecipe(db, 40, 3, "");
      expect(trioOnly).toHaveLength(3);
      expect(new Set(trioOnly.map((r) => r.group_id))).toEqual(new Set([2]));
      for (const row of trioOnly) expect(row.instance_count).toBe(3);

      // instance_count is the in-scope (path_prefix) count: scoping the trio
      // down to 2 of its 3 instances puts it below min_count=3.
      const scopedOut = runRecipe(db, 40, 3, "src/trio1-");
      expect(scopedOut).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("applies min_count before the top-50 selection (round 2 item 2)", () => {
    const { db } = recipeDb();
    try {
      const pairCount = 50;
      seedFiles(
        db,
        Array.from({ length: pairCount }, (_, i) => [
          `src/pair${i}-a.ts`,
          `src/pair${i}-b.ts`,
        ]).flat(),
      );
      seedFiles(db, ["src/trio-a.ts", "src/trio-b.ts", "src/trio-c.ts"]);
      insertCloneGroups(db, [
        ...Array.from({ length: pairCount }, (_, i) => ({
          id: i + 1,
          mode: "strict",
          token_length: 100,
          instance_count: 2,
        })),
        { id: 51, mode: "strict", token_length: 50, instance_count: 3 },
      ]);
      insertCloneInstances(db, [
        ...Array.from({ length: pairCount }, (_, i) => i + 1).flatMap((id) => [
          {
            group_id: id,
            file_path: `src/pair${id - 1}-a.ts`,
            line_start: 1,
            line_end: 2,
            token_start: 0,
            token_length: 100,
          },
          {
            group_id: id,
            file_path: `src/pair${id - 1}-b.ts`,
            line_start: 1,
            line_end: 2,
            token_start: 0,
            token_length: 100,
          },
        ]),
        ...["src/trio-a.ts", "src/trio-b.ts", "src/trio-c.ts"].map(
          (file_path) => ({
            group_id: 51,
            file_path,
            line_start: 1,
            line_end: 2,
            token_start: 0,
            token_length: 50,
          }),
        ),
      ]);

      // The 50 pair groups outrank the trio on token_length, so a filter
      // applied after LIMIT 50 would return nothing. Filtered first,
      // min_count=3 returns exactly the trio (3 rows, 1 group).
      const rows = runRecipe(db, 40, 3, "");
      expect(rows).toHaveLength(3);
      expect(new Set(rows.map((r) => r.group_id))).toEqual(new Set([51]));
    } finally {
      db.close();
    }
  });
});
