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
import { isCloneMarkerToken } from "./clone-detection";

function recipeDb(): { db: CodemapDatabase } {
  const db = openCodemapDatabase(":memory:");
  createSchema(db);
  return { db };
}

function seedFiles(db: CodemapDatabase, paths: readonly string[]): void {
  for (const path of paths) {
    insertFile(db, {
      path,
      content_hash: `hash-${path}`,
      size: 1,
      line_count: 1,
      language: "ts",
      last_modified: 0,
      indexed_at: 0,
    });
  }
}

function seedStream(
  db: CodemapDatabase,
  filePath: string,
  tokens: readonly string[],
  mode = "strict",
): void {
  upsertCloneTokenStream(
    db,
    `hash-${filePath}`,
    mode,
    tokens,
    tokens.map((_, i) => i + 1),
  );
}

function codeStream(n: number): string[] {
  return Array.from({ length: n }, (_, i) => `code${i}`);
}

function recipeSql(): string {
  return readFileSync(
    new URL("../../templates/recipes/clone-hotspots.sql", import.meta.url),
    "utf8",
  );
}

interface RecipeRow {
  file_path: string;
  duplicated_tokens: number;
  total_tokens: number;
  clone_count: number;
  group_count: number;
  shared_with_files: number;
}

function runRecipe(
  db: CodemapDatabase,
  minTokens: number,
  pathPrefix: string,
  rowLimit: number,
): RecipeRow[] {
  return db
    .query<RecipeRow>(recipeSql())
    .all(minTokens, pathPrefix, rowLimit, 0);
}

function sqlIsMarker(db: CodemapDatabase, token: string): boolean {
  const row = db
    .query<{ m: number }>(
      "SELECT CASE WHEN ? IN ('/','hole') OR ? GLOB 'f:*' THEN 1 ELSE 0 END AS m",
    )
    .get(token, token) as { m: number };
  return row.m === 1;
}

/**
 * Token-stream fixture, numbers worked out by hand below.
 *
 * Every file is 200 code tokens (no markers), so code rank = stream position + 1.
 * Instances are `token_start` in the stream, `tokenLength` code tokens:
 * - G1 (50 tokens): a.ts @0 → ranks [1,50], b.ts @0 → [1,50]
 * - G2 (50 tokens): a.ts @20 → [21,70] (overlaps G1 by 30 in a.ts), c.ts @0 → [1,50]
 * - G3 (30 tokens): a.ts @150 → [151,180], d.ts @0 → [1,30] — under min 40
 * - G4 (50 tokens): a.ts @70 → [71,120] and a.ts @90 → [91,140] (overlap 30,
 *   two copies in one file), b.ts @50 → [51,100]
 *
 * At min_tokens=40 (G3 excluded):
 * - a.ts: [1,50] ∪ [21,70] = [1,70] (70), plus [71,140] (70) = 140 duplicated,
 *   clone_count 4, group_count 3, shared_with_files {b.ts,c.ts} = 2, total 200
 * - b.ts: [1,50] ∪ [51,100] = [1,100] = 100 (adjacent, no gap counted),
 *   clone_count 2, group_count 2, shared {a.ts} = 1, total 200
 * - c.ts: [1,50] = 50, clone_count 1, group_count 1, shared {a.ts} = 1, total 200
 * - d.ts: only G3 → no row. Rank: a 140 > b 100 > c 50.
 *
 * At min_tokens=30 (G3 included):
 * - a.ts: 140 + [151,180] (30 disjoint) = 170, clone_count 5, group_count 4,
 *   shared {b.ts,c.ts,d.ts} = 3, total 200
 * - d.ts: [1,30] = 30, clone_count 1, group_count 1, shared {a.ts} = 1, total 200
 * Rank: a 170 > b 100 > c 50 > d 30.
 */
function seedOverlap(db: CodemapDatabase): void {
  seedFiles(db, ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"]);
  for (const p of ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"]) {
    seedStream(db, p, codeStream(200));
  }
  insertCloneGroups(db, [
    { id: 1, mode: "strict", token_length: 50, instance_count: 2 },
    { id: 2, mode: "strict", token_length: 50, instance_count: 2 },
    { id: 3, mode: "strict", token_length: 30, instance_count: 2 },
    { id: 4, mode: "strict", token_length: 50, instance_count: 3 },
  ]);
  insertCloneInstances(db, [
    {
      group_id: 1,
      file_path: "src/a.ts",
      line_start: 1,
      line_end: 50,
      token_start: 0,
      token_length: 50,
    },
    {
      group_id: 1,
      file_path: "src/b.ts",
      line_start: 1,
      line_end: 50,
      token_start: 0,
      token_length: 50,
    },
    {
      group_id: 2,
      file_path: "src/a.ts",
      line_start: 1,
      line_end: 50,
      token_start: 20,
      token_length: 50,
    },
    {
      group_id: 2,
      file_path: "src/c.ts",
      line_start: 1,
      line_end: 50,
      token_start: 0,
      token_length: 50,
    },
    {
      group_id: 3,
      file_path: "src/a.ts",
      line_start: 1,
      line_end: 30,
      token_start: 150,
      token_length: 30,
    },
    {
      group_id: 3,
      file_path: "src/d.ts",
      line_start: 1,
      line_end: 30,
      token_start: 0,
      token_length: 30,
    },
    {
      group_id: 4,
      file_path: "src/a.ts",
      line_start: 1,
      line_end: 50,
      token_start: 70,
      token_length: 50,
    },
    {
      group_id: 4,
      file_path: "src/a.ts",
      line_start: 1,
      line_end: 50,
      token_start: 90,
      token_length: 50,
    },
    {
      group_id: 4,
      file_path: "src/b.ts",
      line_start: 1,
      line_end: 50,
      token_start: 50,
      token_length: 50,
    },
  ]);
}

describe("clone-hotspots recipe SQL", () => {
  it("counts overlapping spans once: union, not sum (hand count above)", () => {
    const { db } = recipeDb();
    try {
      seedOverlap(db);
      const rows = runRecipe(db, 40, "", 20);
      expect(rows).toEqual([
        {
          file_path: "src/a.ts",
          duplicated_tokens: 140,
          total_tokens: 200,
          clone_count: 4,
          group_count: 3,
          shared_with_files: 2,
        },
        {
          file_path: "src/b.ts",
          duplicated_tokens: 100,
          total_tokens: 200,
          clone_count: 2,
          group_count: 2,
          shared_with_files: 1,
        },
        {
          file_path: "src/c.ts",
          duplicated_tokens: 50,
          total_tokens: 200,
          clone_count: 1,
          group_count: 1,
          shared_with_files: 1,
        },
      ]);
      for (const r of rows) {
        expect(r.duplicated_tokens).toBeLessThanOrEqual(r.total_tokens);
      }
    } finally {
      db.close();
    }
  });

  it("honours min_tokens: groups under it are excluded", () => {
    const { db } = recipeDb();
    try {
      seedOverlap(db);
      expect(runRecipe(db, 30, "", 20)).toEqual([
        {
          file_path: "src/a.ts",
          duplicated_tokens: 170,
          total_tokens: 200,
          clone_count: 5,
          group_count: 4,
          shared_with_files: 3,
        },
        {
          file_path: "src/b.ts",
          duplicated_tokens: 100,
          total_tokens: 200,
          clone_count: 2,
          group_count: 2,
          shared_with_files: 1,
        },
        {
          file_path: "src/c.ts",
          duplicated_tokens: 50,
          total_tokens: 200,
          clone_count: 1,
          group_count: 1,
          shared_with_files: 1,
        },
        {
          file_path: "src/d.ts",
          duplicated_tokens: 30,
          total_tokens: 200,
          clone_count: 1,
          group_count: 1,
          shared_with_files: 1,
        },
      ]);
    } finally {
      db.close();
    }
  });

  it("drops a file whose only other copy is in a test", () => {
    const { db } = recipeDb();
    try {
      const paths = ["src/a.ts", "src/a.test.ts", "lib/b.ts", "src/c.ts"];
      seedFiles(db, paths);
      for (const path of paths) seedStream(db, path, codeStream(100));
      insertCloneGroups(db, [
        { id: 1, mode: "strict", token_length: 50, instance_count: 2 },
        { id: 2, mode: "strict", token_length: 40, instance_count: 2 },
      ]);
      const at = (group_id: number, file_path: string, length: number) => ({
        group_id,
        file_path,
        line_start: 1,
        line_end: length,
        token_start: 0,
        token_length: length,
      });
      insertCloneInstances(db, [
        at(1, "src/a.ts", 50),
        at(1, "src/a.test.ts", 50),
        at(2, "lib/b.ts", 40),
        at(2, "src/c.ts", 40),
      ]);
      const files = (prefix: string, tests: number) =>
        db
          .query<RecipeRow>(recipeSql())
          .all(40, prefix, 20, tests)
          .map((r) => r.file_path);
      expect(files("", 0)).toEqual(["lib/b.ts", "src/c.ts"]);
      expect(files("", 1)).toHaveLength(4);
      // The other copy lies outside the prefix and still counts.
      expect(files("src/", 0)).toEqual(["src/c.ts"]);
    } finally {
      db.close();
    }
  });

  it("counts nested groups once: a group inside another adds nothing", () => {
    const { db } = recipeDb();
    try {
      seedFiles(db, ["src/a.ts", "src/b.ts"]);
      seedStream(db, "src/a.ts", codeStream(100));
      seedStream(db, "src/b.ts", codeStream(100));
      insertCloneGroups(db, [
        { id: 1, mode: "strict", token_length: 50, instance_count: 2 },
        { id: 2, mode: "strict", token_length: 10, instance_count: 2 },
      ]);
      insertCloneInstances(db, [
        {
          group_id: 1,
          file_path: "src/a.ts",
          line_start: 1,
          line_end: 50,
          token_start: 0,
          token_length: 50,
        },
        {
          group_id: 1,
          file_path: "src/b.ts",
          line_start: 1,
          line_end: 50,
          token_start: 0,
          token_length: 50,
        },
        {
          group_id: 2,
          file_path: "src/a.ts",
          line_start: 6,
          line_end: 15,
          token_start: 5,
          token_length: 10,
        },
        {
          group_id: 2,
          file_path: "src/b.ts",
          line_start: 6,
          line_end: 15,
          token_start: 5,
          token_length: 10,
        },
      ]);
      // [1,50] contains [6,15]; union stays 50, not 60. Both groups still counted in clone_count.
      expect(runRecipe(db, 5, "", 20)).toEqual([
        {
          file_path: "src/a.ts",
          duplicated_tokens: 50,
          total_tokens: 100,
          clone_count: 2,
          group_count: 2,
          shared_with_files: 1,
        },
        {
          file_path: "src/b.ts",
          duplicated_tokens: 50,
          total_tokens: 100,
          clone_count: 2,
          group_count: 2,
          shared_with_files: 1,
        },
      ]);
    } finally {
      db.close();
    }
  });

  it("counts two copies in one file once when they overlap, twice when they are disjoint", () => {
    const { db } = recipeDb();
    try {
      seedFiles(db, ["src/a.ts", "src/b.ts"]);
      seedStream(db, "src/a.ts", codeStream(200));
      seedStream(db, "src/b.ts", codeStream(200));
      insertCloneGroups(db, [
        { id: 1, mode: "strict", token_length: 50, instance_count: 3 },
      ]);
      insertCloneInstances(db, [
        {
          group_id: 1,
          file_path: "src/a.ts",
          line_start: 1,
          line_end: 50,
          token_start: 0,
          token_length: 50,
        },
        {
          group_id: 1,
          file_path: "src/a.ts",
          line_start: 20,
          line_end: 69,
          token_start: 20,
          token_length: 50,
        },
        {
          group_id: 1,
          file_path: "src/b.ts",
          line_start: 1,
          line_end: 50,
          token_start: 0,
          token_length: 50,
        },
      ]);
      // a: [1,50] ∪ [21,70] = [1,70] = 70 (overlap 30 counted once). If summed would be 100.
      const rows = runRecipe(db, 40, "", 20);
      expect(rows).toEqual([
        {
          file_path: "src/a.ts",
          duplicated_tokens: 70,
          total_tokens: 200,
          clone_count: 2,
          group_count: 1,
          shared_with_files: 1,
        },
        {
          file_path: "src/b.ts",
          duplicated_tokens: 50,
          total_tokens: 200,
          clone_count: 1,
          group_count: 1,
          shared_with_files: 1,
        },
      ]);
      expect(rows[0]?.duplicated_tokens).toBeLessThan(100);
    } finally {
      db.close();
    }
  });

  it("counts code tokens only when a span starts or ends next to markers (and when markers sit inside)", () => {
    const { db } = recipeDb();
    try {
      // Stream: code0, code1, "/", code2, code3, "f:field", code4, code5, "hole", code6, code7, code8
      // Positions: 0 code0(rank1),1 code1(2),2 "/" marker,3 code2(3),4 code3(4),5 f:field marker,
      // 6 code4(5),7 code5(6),8 hole marker,9 code6(7),10 code7(8),11 code8(9). Total 9 code.
      const tokens = [
        "code0",
        "code1",
        "/",
        "code2",
        "code3",
        "f:field",
        "code4",
        "code5",
        "hole",
        "code6",
        "code7",
        "code8",
      ];
      seedFiles(db, ["src/a.ts", "src/b.ts"]);
      seedStream(db, "src/a.ts", tokens);
      seedStream(db, "src/b.ts", tokens);
      insertCloneGroups(db, [
        { id: 1, mode: "strict", token_length: 3, instance_count: 2 },
        { id: 2, mode: "strict", token_length: 2, instance_count: 2 },
        { id: 3, mode: "strict", token_length: 2, instance_count: 2 },
      ]);
      insertCloneInstances(db, [
        // Starts just before "/"? Starts at code1 and runs 3 code tokens crossing "/":
        // positions 1(code1),3(code2),4(code3) → ranks 2,3,4. Marker at 2 not counted.
        {
          group_id: 1,
          file_path: "src/a.ts",
          line_start: 2,
          line_end: 4,
          token_start: 1,
          token_length: 3,
        },
        {
          group_id: 1,
          file_path: "src/b.ts",
          line_start: 2,
          line_end: 4,
          token_start: 1,
          token_length: 3,
        },
        // Starts immediately after "/" marker: position 3 (code2) for 2 codes → ranks 3,4 (overlap with G1)
        {
          group_id: 2,
          file_path: "src/a.ts",
          line_start: 4,
          line_end: 5,
          token_start: 3,
          token_length: 2,
        },
        {
          group_id: 2,
          file_path: "src/b.ts",
          line_start: 4,
          line_end: 5,
          token_start: 3,
          token_length: 2,
        },
        // Starts immediately after "hole" marker: position 9 (code6) for 2 codes → ranks 7,8
        {
          group_id: 3,
          file_path: "src/a.ts",
          line_start: 10,
          line_end: 11,
          token_start: 9,
          token_length: 2,
        },
        {
          group_id: 3,
          file_path: "src/b.ts",
          line_start: 10,
          line_end: 11,
          token_start: 9,
          token_length: 2,
        },
      ]);
      // Union for a/b: G1 {2,3,4} ∪ G2 {3,4} = {2,3,4} (3) plus G3 {7,8} (2) = 5. Total 9.
      // If markers were counted as code, stream intervals would be larger (positions 1-4 =4 stream slots, 3-4=2, 9-10=2) and counts would differ.
      expect(runRecipe(db, 2, "", 20)).toEqual([
        {
          file_path: "src/a.ts",
          duplicated_tokens: 5,
          total_tokens: 9,
          clone_count: 3,
          group_count: 3,
          shared_with_files: 1,
        },
        {
          file_path: "src/b.ts",
          duplicated_tokens: 5,
          total_tokens: 9,
          clone_count: 3,
          group_count: 3,
          shared_with_files: 1,
        },
      ]);
    } finally {
      db.close();
    }
  });

  it("SQL marker predicate matches isCloneMarkerToken", () => {
    const { db } = recipeDb();
    try {
      const samples = [
        "/",
        "hole",
        "f:field",
        "f:",
        "f",
        "hol",
        "h",
        "",
        "0",
        "code0",
        "id:1",
        "F:field",
        "f:Foo",
        "/hole",
        "hole/",
        "f:/",
        "f:hole",
        "x/f:field",
        "hole ",
        "f: field",
      ];
      for (const token of samples) {
        expect(sqlIsMarker(db, token)).toBe(isCloneMarkerToken(token));
      }
      // And the counting predicate (NOT marker) agrees on a mixed stream.
      const mixed = ["a", "/", "b", "hole", "c", "f:x", "d", "e"];
      const jsCode = mixed.filter((t) => !isCloneMarkerToken(t)).length;
      const rows = db
        .query<{ total: number }>(
          "SELECT COUNT(*) AS total FROM json_each(?) WHERE value NOT IN ('/','hole') AND value NOT GLOB 'f:*'",
        )
        .get(JSON.stringify(mixed)) as { total: number };
      expect(rows.total).toBe(jsCode);
    } finally {
      db.close();
    }
  });

  it("brute-force walk matches the recipe for a generated fixture with many overlapping clones", () => {
    const { db } = recipeDb();
    try {
      const paths = ["src/x.ts", "src/y.ts", "src/z.ts"];
      seedFiles(db, paths);
      const streams = new Map<string, string[]>();
      for (const p of paths) {
        const tokens: string[] = [];
        for (let i = 0; i < 300; i++) {
          if (i % 7 === 6) tokens.push(i % 14 === 6 ? "/" : "hole");
          else if (i % 11 === 5) tokens.push("f:field");
          else tokens.push(`code${i}`);
        }
        streams.set(p, tokens);
        seedStream(db, p, tokens);
      }
      let seed = 42;
      const rand = (max: number) => {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        return seed % max;
      };
      const groups: {
        id: number;
        mode: string;
        token_length: number;
        instance_count: number;
      }[] = [];
      const instances: {
        group_id: number;
        file_path: string;
        line_start: number;
        line_end: number;
        token_start: number;
        token_length: number;
      }[] = [];
      const codePositionsByFile = new Map<string, number[]>();
      for (const p of paths) {
        const toks = streams.get(p)!;
        const pos: number[] = [];
        for (let i = 0; i < toks.length; i++)
          if (!isCloneMarkerToken(toks[i]!)) pos.push(i);
        codePositionsByFile.set(p, pos);
      }
      const pickStart = (file: string, len: number): number => {
        const positions = codePositionsByFile.get(file)!;
        const maxIdx = positions.length - len;
        const idx = maxIdx <= 0 ? 0 : rand(maxIdx);
        return positions[idx]!;
      };
      for (let g = 1; g <= 24; g++) {
        const len = 20 + (g % 3) * 10;
        const count = 2 + (g % 2);
        const files = paths.slice(0, count);
        let picks = files;
        if (count === 2) {
          const start = g % 3;
          picks = [paths[start]!, paths[(start + 1) % 3]!];
        }
        groups.push({
          id: g,
          mode: "strict",
          token_length: len,
          instance_count: picks.length,
        });
        for (const f of picks) {
          const start = pickStart(f, len);
          instances.push({
            group_id: g,
            file_path: f,
            line_start: 1,
            line_end: 1,
            token_start: start,
            token_length: len,
          });
        }
      }
      const nestLen = 5;
      const nestId = 25;
      groups.push({
        id: nestId,
        mode: "strict",
        token_length: nestLen,
        instance_count: 2,
      });
      const nestFiles = ["src/x.ts", "src/y.ts"];
      for (const f of nestFiles) {
        const start = pickStart(f, nestLen);
        instances.push({
          group_id: nestId,
          file_path: f,
          line_start: 1,
          line_end: 1,
          token_start: start,
          token_length: nestLen,
        });
      }
      const twoId = 26;
      const twoLen = 30;
      groups.push({
        id: twoId,
        mode: "strict",
        token_length: twoLen,
        instance_count: 3,
      });
      instances.push({
        group_id: twoId,
        file_path: "src/x.ts",
        line_start: 1,
        line_end: 1,
        token_start: pickStart("src/x.ts", twoLen),
        token_length: twoLen,
      });
      instances.push({
        group_id: twoId,
        file_path: "src/x.ts",
        line_start: 1,
        line_end: 1,
        token_start: pickStart("src/x.ts", twoLen),
        token_length: twoLen,
      });
      instances.push({
        group_id: twoId,
        file_path: "src/z.ts",
        line_start: 1,
        line_end: 1,
        token_start: pickStart("src/z.ts", twoLen),
        token_length: twoLen,
      });

      insertCloneGroups(db, groups);
      insertCloneInstances(db, instances);

      const minTokens = nestLen;
      const expected = new Map<string, { duplicated: number; total: number }>();
      for (const p of paths) {
        const toks = streams.get(p)!;
        const total = toks.filter((t) => !isCloneMarkerToken(t)).length;
        const covered = new Set<number>();
        for (const inst of instances) {
          if (inst.file_path !== p) continue;
          const len = inst.token_length;
          let pos = inst.token_start;
          let need = len;
          while (need > 0 && pos < toks.length) {
            const tok = toks[pos]!;
            if (!isCloneMarkerToken(tok)) {
              covered.add(pos);
              need--;
            }
            pos++;
          }
        }
        expected.set(p, { duplicated: covered.size, total });
      }
      const rows = runRecipe(db, minTokens, "", 20);
      const byFile = new Map(rows.map((r) => [r.file_path, r]));
      for (const [p, exp] of expected) {
        const row = byFile.get(p);
        if (exp.duplicated === 0) {
          expect(row).toBeUndefined();
        } else {
          expect(row?.duplicated_tokens).toBe(exp.duplicated);
          expect(row?.total_tokens).toBe(exp.total);
          expect(row!.duplicated_tokens).toBeLessThanOrEqual(row!.total_tokens);
        }
      }
      let summed = 0;
      const worstFile = paths[0]!;
      for (const inst of instances)
        if (inst.file_path === worstFile) summed += inst.token_length;
      const bruteDup = expected.get(worstFile)!.duplicated;
      expect(bruteDup).toBeLessThan(summed);
    } finally {
      db.close();
    }
  });

  it("treats path_prefix as a literal prefix, not a LIKE pattern", () => {
    const { db } = recipeDb();
    try {
      seedFiles(db, [
        "src/a_b/c.ts",
        "src/aXb/c.ts",
        "src/p%q.ts",
        "src/pXq.ts",
      ]);
      for (const p of [
        "src/a_b/c.ts",
        "src/aXb/c.ts",
        "src/p%q.ts",
        "src/pXq.ts",
      ]) {
        seedStream(db, p, codeStream(60));
      }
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
      expect(runRecipe(db, 40, "src/a_b/", 20)).toEqual([
        {
          file_path: "src/a_b/c.ts",
          duplicated_tokens: 50,
          total_tokens: 60,
          clone_count: 1,
          group_count: 1,
          shared_with_files: 0,
        },
      ]);
      expect(runRecipe(db, 40, "src/p%q", 20).map((r) => r.file_path)).toEqual([
        "src/p%q.ts",
      ]);
    } finally {
      db.close();
    }
  });

  it("caps rows at row_limit after ranking by duplicated_tokens", () => {
    const { db } = recipeDb();
    try {
      seedOverlap(db);
      const rows = runRecipe(db, 40, "", 1);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.file_path).toBe("src/a.ts");
      expect(rows[0]?.duplicated_tokens).toBe(140);
    } finally {
      db.close();
    }
  });

  it("ranks equal duplicated_tokens by file_path (stable tie order)", () => {
    const { db } = recipeDb();
    try {
      seedFiles(db, ["src/b.ts", "src/a.ts"]);
      seedStream(db, "src/a.ts", codeStream(60));
      seedStream(db, "src/b.ts", codeStream(60));
      insertCloneGroups(db, [
        { id: 1, mode: "strict", token_length: 50, instance_count: 2 },
      ]);
      insertCloneInstances(db, [
        {
          group_id: 1,
          file_path: "src/b.ts",
          line_start: 5,
          line_end: 9,
          token_start: 0,
          token_length: 50,
        },
        {
          group_id: 1,
          file_path: "src/a.ts",
          line_start: 5,
          line_end: 9,
          token_start: 0,
          token_length: 50,
        },
      ]);
      const rows = runRecipe(db, 40, "", 20);
      expect(rows.map((r) => r.file_path)).toEqual(["src/a.ts", "src/b.ts"]);
      expect(rows.map((r) => r.duplicated_tokens)).toEqual([50, 50]);
    } finally {
      db.close();
    }
  });

  it("returns no rows and no error when no clones are stored (detector off)", () => {
    const { db } = recipeDb();
    try {
      expect(runRecipe(db, 40, "", 20)).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("never exceeds total_tokens on a long span (duplicated bounded by the file)", () => {
    const { db } = recipeDb();
    try {
      seedFiles(db, ["src/a.ts", "src/b.ts"]);
      seedStream(db, "src/a.ts", codeStream(5000));
      seedStream(db, "src/b.ts", codeStream(5000));
      insertCloneGroups(db, [
        { id: 1, mode: "strict", token_length: 50, instance_count: 2 },
      ]);
      insertCloneInstances(db, [
        {
          group_id: 1,
          file_path: "src/a.ts",
          line_start: 1,
          line_end: 5000,
          token_start: 0,
          token_length: 5000,
        },
        {
          group_id: 1,
          file_path: "src/b.ts",
          line_start: 1,
          line_end: 5000,
          token_start: 0,
          token_length: 5000,
        },
      ]);
      // Hand-clamped: token_length 5000 would extend past the 5000-code stream by 0, so union is the whole file.
      const rows = runRecipe(db, 40, "", 20);
      expect(rows).toEqual([
        {
          file_path: "src/a.ts",
          duplicated_tokens: 5000,
          total_tokens: 5000,
          clone_count: 1,
          group_count: 1,
          shared_with_files: 1,
        },
        {
          file_path: "src/b.ts",
          duplicated_tokens: 5000,
          total_tokens: 5000,
          clone_count: 1,
          group_count: 1,
          shared_with_files: 1,
        },
      ]);
      for (const r of rows)
        expect(r.duplicated_tokens).toBeLessThanOrEqual(r.total_tokens);
    } finally {
      db.close();
    }
  });

  it("ignores a second cached mode: only the instances' mode stream counts", () => {
    const { db } = recipeDb();
    try {
      seedFiles(db, ["src/a.ts", "src/b.ts"]);
      // Strict streams are 100 code tokens.
      seedStream(db, "src/a.ts", codeStream(100), "strict");
      seedStream(db, "src/b.ts", codeStream(100), "strict");
      // A stale second mode with a very different length must not double or mix rows.
      // Renamed streams are 999 tokens; if the query joined without mode it would see two streams per file.
      seedStream(db, "src/a.ts", codeStream(999), "renamed");
      seedStream(db, "src/b.ts", codeStream(999), "renamed");
      insertCloneGroups(db, [
        { id: 1, mode: "strict", token_length: 50, instance_count: 2 },
      ]);
      insertCloneInstances(db, [
        {
          group_id: 1,
          file_path: "src/a.ts",
          line_start: 1,
          line_end: 50,
          token_start: 0,
          token_length: 50,
        },
        {
          group_id: 1,
          file_path: "src/b.ts",
          line_start: 1,
          line_end: 50,
          token_start: 0,
          token_length: 50,
        },
      ]);
      const rows = runRecipe(db, 40, "", 20);
      expect(rows).toEqual([
        {
          file_path: "src/a.ts",
          duplicated_tokens: 50,
          total_tokens: 100,
          clone_count: 1,
          group_count: 1,
          shared_with_files: 1,
        },
        {
          file_path: "src/b.ts",
          duplicated_tokens: 50,
          total_tokens: 100,
          clone_count: 1,
          group_count: 1,
          shared_with_files: 1,
        },
      ]);
    } finally {
      db.close();
    }
  });
});
