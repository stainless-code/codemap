import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { hashContent } from "../hash";
import { openCodemapDatabase } from "../sqlite-db";
import {
  buildDecisionSurface,
  citedColumns,
  computeEvidenceHash,
  computeSignalId,
  DECISION_SURFACE_VERSION,
  getFileHashesForPaths,
  normaliseRecipeParams,
  readDecisionSurface,
  referencedFiles,
  serialiseDecisionSurface,
  signalRecipeKey,
  stableStringify,
  withSignalIds,
  writeDecisionSurfaceFile,
} from "./decision-surface";
import type { DecisionSurfaceDocument } from "./decision-surface";
import type { RecipeParam } from "./recipes-loader";

const INDEX = {
  commit: "deadbeef",
  last_indexed_commit: "deadbeef",
  schema_version: 41,
  fingerprint: "fp",
};

const FILE_HASHES = new Map([["src/a.ts", "hash-a"]]);

describe("stableStringify", () => {
  it("sorts keys at every depth and drops undefined members", () => {
    expect(stableStringify({ b: 1, a: { d: 2, c: [3, { f: 4, e: 5 }] } })).toBe(
      '{"a":{"c":[3,{"e":5,"f":4}],"d":2},"b":1}',
    );
    expect(stableStringify({ a: 1, b: undefined })).toBe('{"a":1}');
    expect(stableStringify([{ b: 1, a: 2 }])).toBe('[{"a":2,"b":1}]');
  });
});

describe("normaliseRecipeParams", () => {
  const declared: RecipeParam[] = [
    { name: "name_pattern", type: "string" },
    { name: "limit", type: "number" },
    { name: "include_tests", type: "boolean" },
    { name: "optional", type: "string" },
  ];

  it("sorts names, canonicalises values and omits omitted optional params", () => {
    expect(normaliseRecipeParams(declared, ["%Query%", 25, 0, null])).toEqual({
      include_tests: "0",
      limit: "25",
      name_pattern: "%Query%",
    });
  });

  it("returns an empty map when the recipe declares no params", () => {
    expect(normaliseRecipeParams(undefined, undefined)).toEqual({});
    expect(normaliseRecipeParams([], [])).toEqual({});
  });
});

describe("citedColumns", () => {
  it("drops positions, volatile columns, integer ids and row_key", () => {
    expect(
      citedColumns({
        row_key: "{}",
        file_path: "src/a.ts",
        name: "alpha",
        line_start: 3,
        line_end: 9,
        name_column_start: 16,
        name_column_end: 21,
        indexed_at: "2026-01-01",
        created_at: 1,
        first_seen_at: 2,
        symbol_id: 42,
        external_id: "uuid",
        kind: "function",
      }),
    ).toEqual(["external_id", "file_path", "kind", "name"]);
  });

  it("drops the anchor columns — an anchor is never evidence", () => {
    expect(
      citedColumns({
        file_path: "src/a.ts",
        name: "alpha",
        signal_id: "sig_0123456789abcdef0123456789abcdef",
        evidence_hash: "f".repeat(64),
        row_key: "{}",
      }),
    ).toEqual(["file_path", "name"]);
  });

  it("drops if_hash — an apply control, never recipe evidence", () => {
    expect(
      citedColumns({
        file_path: "src/a.ts",
        name: "alpha",
        if_hash: "f".repeat(64),
      }),
    ).toEqual(["file_path", "name"]);
  });
});

describe("referencedFiles", () => {
  it("picks path-shaped string columns, sorted and deduped", () => {
    expect(
      referencedFiles({
        to_path: "src/b.ts",
        from_path: "src/a.ts",
        resolved_path: "src/a.ts",
        file_path: "src/c.ts",
        path: "src/d.ts",
        in_file: "src/e.ts",
        line_start: 1,
        name: "nope",
        null_path: null,
      }),
    ).toEqual(["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"]);
  });
});

describe("computeSignalId", () => {
  const rowKey = '{"file_path":"src/a.ts","name":"alpha"}';

  it("is stable for identical recipe, params and row identity", () => {
    const a = computeSignalId({
      recipeId: "find-references",
      sql: "SELECT 1",
      params: { name: "alpha" },
      rowKey,
    });
    const b = computeSignalId({
      recipeId: "find-references",
      sql: "SELECT 1",
      params: { name: "alpha" },
      rowKey,
    });
    expect(a).toBe(b);
    expect(a.startsWith("sig_")).toBe(true);
    expect(a.slice(4)).toHaveLength(32);
  });

  it("is independent of param insertion order", () => {
    const a = computeSignalId({
      recipeId: "r",
      sql: "SELECT 1",
      params: normaliseRecipeParams(
        [
          { name: "b", type: "string" },
          { name: "a", type: "string" },
        ],
        ["2", "1"],
      ),
      rowKey,
    });
    const b = computeSignalId({
      recipeId: "r",
      sql: "SELECT 1",
      params: { a: "1", b: "2" },
      rowKey,
    });
    expect(a).toBe(b);
  });

  it("ignores how much of the list is shown", () => {
    const idWith = (params: Record<string, string>) =>
      computeSignalId({ recipeId: "r", sql: "SELECT 1", params, rowKey });
    const id = idWith({ min_lines: "50" });
    expect(idWith({ min_lines: "50", row_limit: "20" })).toBe(id);
    expect(idWith({ min_lines: "50", group_limit: "-1" })).toBe(id);
    expect(idWith({ min_lines: "60" })).not.toBe(id);
  });

  it("ignores the SQL text for a recipe id but keys ad-hoc SQL on it", () => {
    const first = computeSignalId({
      recipeId: "r",
      sql: "SELECT 1",
      params: {},
      rowKey,
    });
    const edited = computeSignalId({
      recipeId: "r",
      sql: "SELECT 2",
      params: {},
      rowKey,
    });
    expect(first).toBe(edited);

    const adhocA = computeSignalId({
      recipeId: null,
      sql: "SELECT 1",
      params: {},
      rowKey,
    });
    const adhocB = computeSignalId({
      recipeId: null,
      sql: "SELECT 2",
      params: {},
      rowKey,
    });
    expect(adhocA).not.toBe(adhocB);
    expect(signalRecipeKey(null, " SELECT 1 ")).toBe(
      `sql:${hashContent("SELECT 1")}`,
    );
  });

  it("changes when params or row identity change", () => {
    const base = { recipeId: "r", sql: "SELECT 1", rowKey };
    expect(computeSignalId({ ...base, params: { a: "1" } })).not.toBe(
      computeSignalId({ ...base, params: { a: "2" } }),
    );
    expect(computeSignalId({ ...base, params: {} })).not.toBe(
      computeSignalId({
        ...base,
        params: {},
        rowKey: '{"file_path":"src/b.ts","name":"alpha"}',
      }),
    );
  });
});

describe("computeEvidenceHash", () => {
  const row = {
    file_path: "src/a.ts",
    name: "alpha",
    kind: "function",
    line_start: 1,
    line_end: 3,
  };

  it("is unchanged by a line shift", () => {
    expect(
      computeEvidenceHash({
        row: { ...row, line_start: 40, line_end: 42 },
        fileHashes: FILE_HASHES,
      }),
    ).toBe(computeEvidenceHash({ row, fileHashes: FILE_HASHES }));
  });

  it("changes when a cited column changes", () => {
    expect(
      computeEvidenceHash({
        row: { ...row, name: "beta" },
        fileHashes: FILE_HASHES,
      }),
    ).not.toBe(computeEvidenceHash({ row, fileHashes: FILE_HASHES }));
  });

  it("changes when a referenced file's content hash changes", () => {
    expect(
      computeEvidenceHash({
        row,
        fileHashes: new Map([["src/a.ts", "hash-b"]]),
      }),
    ).not.toBe(computeEvidenceHash({ row, fileHashes: FILE_HASHES }));
  });

  it("changes when a referenced file leaves the index", () => {
    expect(computeEvidenceHash({ row, fileHashes: new Map() })).not.toBe(
      computeEvidenceHash({ row, fileHashes: FILE_HASHES }),
    );
  });

  it("ignores the anchor columns, so an anchored row hashes like its source row", () => {
    expect(
      computeEvidenceHash({
        row: {
          ...row,
          signal_id: "sig_0123456789abcdef0123456789abcdef",
          evidence_hash: "f".repeat(64),
          row_key: JSON.stringify({ name: "alpha" }),
        },
        fileHashes: FILE_HASHES,
      }),
    ).toBe(computeEvidenceHash({ row, fileHashes: FILE_HASHES }));
  });

  it("keeps a recipe's own `files` column as evidence", () => {
    expect(
      computeEvidenceHash({
        row: { ...row, files: 3 },
        fileHashes: FILE_HASHES,
      }),
    ).not.toBe(
      computeEvidenceHash({
        row: { ...row, files: 4 },
        fileHashes: FILE_HASHES,
      }),
    );
  });
});

describe("buildDecisionSurface", () => {
  const rows = [
    {
      file_path: "src/a.ts",
      name: "alpha",
      kind: "function",
      line_start: 1,
      line_end: 3,
    },
  ];

  const build = (input: typeof rows) =>
    buildDecisionSurface({
      recipeId: "find-references",
      sql: "SELECT file_path, name, kind, line_start, line_end FROM symbols",
      identity: undefined,
      params: { name: "alpha" },
      param_order: ["name"],
      rows: input,
      fileHashes: FILE_HASHES,
      index: INDEX,
    });

  it("carries the version, recipe, params, revision and row anchors", () => {
    const doc = build(rows);
    expect(doc.version).toBe(DECISION_SURFACE_VERSION);
    expect(doc.recipe).toEqual({
      id: "find-references",
      sql: "SELECT file_path, name, kind, line_start, line_end FROM symbols",
      identity: null,
    });
    expect(doc.params).toEqual({ name: "alpha" });
    expect(doc.param_order).toEqual(["name"]);
    expect(doc.index).toEqual(INDEX);
    expect(doc.row_count).toBe(1);
    expect(doc.rows[0]!.row).toEqual(rows[0]!);
    expect(doc.rows[0]!.row_key).toBe(
      '{"file_path":"src/a.ts","kind":"function","name":"alpha"}',
    );
    expect(doc.rows[0]!.files).toEqual([
      { path: "src/a.ts", content_hash: "hash-a" },
    ]);
  });

  it("keeps signal ids and evidence hashes across a line shift", () => {
    const moved = build([{ ...rows[0]!, line_start: 40, line_end: 42 }]);
    const original = build(rows);
    expect(moved.rows[0]!.signal_id).toBe(original.rows[0]!.signal_id);
    expect(moved.rows[0]!.evidence_hash).toBe(original.rows[0]!.evidence_hash);
    expect(moved.rows[0]!.row.line_start).toBe(40);
  });
});

describe("surface file", () => {
  it("round-trips through an atomic write and refuses another schema version", () => {
    const dir = mkdtempSync(join(tmpdir(), "decision-surface-"));
    const path = join(dir, "nested", "surface.json");
    const doc: DecisionSurfaceDocument = buildDecisionSurface({
      recipeId: null,
      sql: "SELECT 1 AS one",
      params: {},
      param_order: [],
      rows: [{ one: 1 }],
      fileHashes: new Map(),
      index: INDEX,
    });
    try {
      writeDecisionSurfaceFile(path, doc);
      expect(readDecisionSurface(path)).toEqual(doc);
      writeDecisionSurfaceFile(path, doc);
      expect(readDecisionSurface(path)).toEqual(doc);
      expect(serialiseDecisionSurface(doc).endsWith("}\n")).toBe(true);

      writeFileSync(path, JSON.stringify({ ...doc, version: 999 }));
      expect(() => readDecisionSurface(path)).toThrow(/version 999/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("withSignalIds (gate rows)", () => {
  const HASHES = new Map([["src/a.ts", "hash-a"]]);

  it("shares one id for rows with the same key but keeps each row's own evidence", () => {
    const out = withSignalIds({
      rows: [
        { file_path: "src/a.ts", name: "entry", kind: "function" },
        { file_path: "src/a.ts", name: "entry", kind: "class" },
      ],
      recipeId: "r",
      sql: "SELECT file_path, name, kind FROM symbols",
      params: {},
      identity: ["name"],
      fileHashes: HASHES,
    });
    expect(out[0]!.signal_id).toBe(out[1]!.signal_id);
    expect(out[0]!.evidence_hash).not.toBe(out[1]!.evidence_hash);
    const doc = buildDecisionSurface({
      recipeId: "r",
      sql: "SELECT file_path, name, kind FROM symbols",
      identity: ["name"],
      params: {},
      param_order: [],
      rows: [
        { file_path: "src/a.ts", name: "entry", kind: "function" },
        { file_path: "src/a.ts", name: "entry", kind: "class" },
      ],
      fileHashes: HASHES,
      index: INDEX,
    });
    expect(out[0]!.signal_id).toBe(doc.rows[0]!.signal_id);
    expect(out[0]!.evidence_hash).toBe(doc.rows[0]!.evidence_hash);
    expect(out[1]!.signal_id).toBe(doc.rows[1]!.signal_id);
    expect(out[1]!.evidence_hash).toBe(doc.rows[1]!.evidence_hash);
  });

  it("overwrites a clashing recipe signal_id instead of keeping it", () => {
    const out = withSignalIds({
      rows: [{ name: "entry", signal_id: "spoofed", evidence_hash: "spoofed" }],
      recipeId: "clash",
      sql: "SELECT name FROM symbols",
      params: {},
      identity: ["name"],
      fileHashes: new Map(),
    });
    expect(out[0]!.signal_id).toBe(
      computeSignalId({
        recipeId: "clash",
        sql: "SELECT name FROM symbols",
        params: {},
        rowKey: '{"name":"entry"}',
      }),
    );
    expect(out[0]!.signal_id).not.toBe("spoofed");
    expect(out[0]!.evidence_hash).not.toBe("spoofed");
  });
});

describe("getFileHashesForPaths", () => {
  it("returns hashes only for the requested paths and `null` behaviour for missing", () => {
    const db = openCodemapDatabase(":memory:");
    try {
      db.run(
        "CREATE TABLE files (path TEXT PRIMARY KEY, content_hash TEXT NOT NULL)",
      );
      db.run(
        "INSERT INTO files VALUES ('src/a.ts', 'hash-a'), ('src/b.ts', 'hash-b')",
      );
      expect(
        [...getFileHashesForPaths(db, ["src/a.ts", "src/missing.ts"])].sort(),
      ).toEqual([["src/a.ts", "hash-a"]]);
      expect([...getFileHashesForPaths(db, [])]).toEqual([]);
      expect([...getFileHashesForPaths(db, ["src/a.ts", "src/a.ts"])]).toEqual([
        ["src/a.ts", "hash-a"],
      ]);
    } finally {
      db.close();
    }
  });

  it("chunks past the variable limit without one query per row", () => {
    const db = openCodemapDatabase(":memory:");
    try {
      db.run(
        "CREATE TABLE files (path TEXT PRIMARY KEY, content_hash TEXT NOT NULL)",
      );
      const params = Array.from({ length: 1200 }, (_, i) => `src/f${i}.ts`);
      for (const p of params)
        db.run("INSERT INTO files VALUES (?, ?)", [p, `hash-${p}`]);
      const got = getFileHashesForPaths(db, params);
      expect(got.size).toBe(1200);
      expect(got.get("src/f1199.ts")).toBe("hash-src/f1199.ts");
    } finally {
      db.close();
    }
  });
});
