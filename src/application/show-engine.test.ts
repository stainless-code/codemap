import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import { createIndexes, createTables } from "../db";
import type { CodemapDatabase } from "../db";
import { hashContent } from "../hash";
import { openCodemapDatabase } from "../sqlite-db";
import {
  createSourceReader,
  escapeLikeLiteral,
  findSymbolsByName,
  getIndexedContentHash,
  withSource,
} from "./show-engine";
import type { SymbolMatch } from "./show-engine";

let db: CodemapDatabase;

beforeEach(() => {
  db = openCodemapDatabase(":memory:");
  createTables(db);
  db.run(
    "INSERT INTO files (path, content_hash, size, line_count, language, last_modified, indexed_at) VALUES (?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?)",
    [
      "src/cli/cmd-show.ts",
      "h1",
      100,
      30,
      "ts",
      1,
      1,
      "src/legacy/foo.ts",
      "h2",
      80,
      20,
      "ts",
      1,
      1,
      "src/test/fixtures.ts",
      "h3",
      50,
      15,
      "ts",
      1,
      1,
    ],
  );
  db.run(
    `INSERT INTO symbols (file_path, name, kind, line_start, line_end, signature, is_exported, is_default_export)
     VALUES
       ('src/cli/cmd-show.ts', 'foo', 'function', 5, 15, 'function foo(): void', 1, 0),
       ('src/legacy/foo.ts',   'foo', 'function', 1, 50, 'function foo(arg: string): number', 0, 0),
       ('src/test/fixtures.ts','foo', 'const',    3, 3,  'const foo = 42',                    1, 0),
       ('src/cli/cmd-show.ts', 'bar', 'function', 20, 25,'function bar(): string',           1, 0)`,
  );
});

afterEach(() => {
  db.close();
});

describe("findSymbolsByName", () => {
  it("returns single match for a unique name", () => {
    const r = findSymbolsByName(db, { name: "bar" });
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({
      name: "bar",
      kind: "function",
      file_path: "src/cli/cmd-show.ts",
      line_start: 20,
      line_end: 25,
    });
  });

  it("returns empty array for unknown name", () => {
    expect(findSymbolsByName(db, { name: "no-such-symbol" })).toEqual([]);
  });

  it("EXPLAIN uses idx_symbols_name_covering for equality lookup", () => {
    createIndexes(db);
    const plan = db
      .query(
        `EXPLAIN QUERY PLAN SELECT name, kind, file_path, line_start, line_end, signature,
                      is_exported, parent_name, visibility
               FROM symbols
               WHERE name = ?
               ORDER BY file_path ASC, line_start ASC`,
      )
      .all("foo") as Array<{ detail: string }>;
    const text = plan.map((r) => r.detail).join("\n");
    expect(text).toContain("idx_symbols_name_covering");
    expect(text).toMatch(/USING COVERING INDEX/i);
  });

  it("returns all matches for an ambiguous name (deterministic order)", () => {
    const r = findSymbolsByName(db, { name: "foo" });
    expect(r).toHaveLength(3);
    expect(r.map((m) => m.file_path)).toEqual([
      "src/cli/cmd-show.ts",
      "src/legacy/foo.ts",
      "src/test/fixtures.ts",
    ]);
  });

  it("filters by kind when set", () => {
    const r = findSymbolsByName(db, { name: "foo", kind: "const" });
    expect(r).toHaveLength(1);
    expect(r[0]!.file_path).toBe("src/test/fixtures.ts");
  });

  it("kind=function narrows ambiguous name to 2 matches", () => {
    const r = findSymbolsByName(db, { name: "foo", kind: "function" });
    expect(r).toHaveLength(2);
    expect(r.map((m) => m.file_path)).toEqual([
      "src/cli/cmd-show.ts",
      "src/legacy/foo.ts",
    ]);
  });

  it("inPath as directory (no extension) treats as prefix", () => {
    const r = findSymbolsByName(db, { name: "foo", inPath: "src/cli" });
    expect(r).toHaveLength(1);
    expect(r[0]!.file_path).toBe("src/cli/cmd-show.ts");
  });

  it("inPath with trailing slash treats as prefix", () => {
    const r = findSymbolsByName(db, { name: "foo", inPath: "src/legacy/" });
    expect(r).toHaveLength(1);
    expect(r[0]!.file_path).toBe("src/legacy/foo.ts");
  });

  it("inPath with file extension treats as exact match", () => {
    const r = findSymbolsByName(db, {
      name: "foo",
      inPath: "src/test/fixtures.ts",
    });
    expect(r).toHaveLength(1);
    expect(r[0]!.kind).toBe("const");
  });

  it("inPath exact-match misses when path doesn't match", () => {
    const r = findSymbolsByName(db, {
      name: "foo",
      inPath: "src/test/other.ts",
    });
    expect(r).toEqual([]);
  });

  it("inPath + kind compose (AND, not OR)", () => {
    const r = findSymbolsByName(db, {
      name: "foo",
      kind: "function",
      inPath: "src/cli",
    });
    expect(r).toHaveLength(1);
    expect(r[0]!.file_path).toBe("src/cli/cmd-show.ts");
  });

  it("returns kind/visibility/parent_name fields", () => {
    const r = findSymbolsByName(db, { name: "bar" });
    expect(r[0]).toMatchObject({
      kind: "function",
      visibility: null,
      parent_name: null,
      is_exported: 1,
    });
  });

  it("name match is case-sensitive", () => {
    expect(findSymbolsByName(db, { name: "FOO" })).toEqual([]);
    expect(findSymbolsByName(db, { name: "Foo" })).toEqual([]);
  });

  it("inPath with `_` matches the literal directory, not via LIKE wildcard", () => {
    db.run(
      "INSERT INTO files (path, content_hash, size, line_count, language, last_modified, indexed_at) VALUES (?, ?, ?, ?, ?, ?, ?), (?, ?, ?, ?, ?, ?, ?)",
      [
        "src/__tests__/setup.ts",
        "h-test",
        10,
        3,
        "ts",
        1,
        1,
        "src/aatestsZZ/decoy.ts",
        "h-decoy",
        10,
        3,
        "ts",
        1,
        1,
      ],
    );
    db.run(
      `INSERT INTO symbols (file_path, name, kind, line_start, line_end, signature, is_exported, is_default_export)
       VALUES
         ('src/__tests__/setup.ts', 'shared', 'function', 1, 1, 'function shared(): void', 1, 0),
         ('src/aatestsZZ/decoy.ts', 'shared', 'function', 1, 1, 'function shared(): void', 1, 0)`,
    );
    const r = findSymbolsByName(db, {
      name: "shared",
      inPath: "src/__tests__",
    });
    expect(r).toHaveLength(1);
    expect(r[0]!.file_path).toBe("src/__tests__/setup.ts");
  });
});

describe("escapeLikeLiteral", () => {
  it("escapes underscores", () => {
    expect(escapeLikeLiteral("foo_bar")).toBe("foo\\_bar");
  });
  it("escapes percents", () => {
    expect(escapeLikeLiteral("100%")).toBe("100\\%");
  });
  it("escapes the backslash escape char itself", () => {
    expect(escapeLikeLiteral("a\\b")).toBe("a\\\\b");
  });
  it("leaves ordinary characters alone", () => {
    expect(escapeLikeLiteral("src/cli/cmd-show.ts")).toBe(
      "src/cli/cmd-show.ts",
    );
  });
});

describe("withSource", () => {
  let projectRoot: string;

  function makeMatch(
    file: string,
    lineStart: number,
    lineEnd: number,
  ): SymbolMatch {
    return {
      name: "x",
      kind: "function",
      file_path: file,
      line_start: lineStart,
      line_end: lineEnd,
      signature: "function x(): void",
      name_line: 1,
      name_column_start: 0,
      name_column_end: 0,
      is_exported: 0,
      parent_name: null,
      visibility: null,
    };
  }

  beforeEach(() => {
    projectRoot = mkdtempSync(join(tmpdir(), "show-engine-source-"));
    mkdirSync(join(projectRoot, "src"), { recursive: true });
  });

  afterEach(() => {
    rmSync(projectRoot, { recursive: true, force: true });
  });

  function indexed(file: string, text: string): void {
    writeFileSync(join(projectRoot, file), text);
    db.run(
      "INSERT INTO files (path, content_hash, size, line_count, language, last_modified, indexed_at) VALUES (?, ?, 1, 1, 'ts', 1, 1)",
      [file, hashContent(text)],
    );
  }

  it("adds the lines of each match, counted from 1", () => {
    indexed("src/x.ts", "line 1\nline 2\nline 3\nline 4\n");
    const matches = [makeMatch("src/x.ts", 2, 3), makeMatch("src/x.ts", 4, 9)];
    expect(withSource(db, matches, projectRoot)).toEqual([
      {
        ...matches[0]!,
        source: "line 2\nline 3",
        stale: false,
        missing: false,
      },
      { ...matches[1]!, source: "line 4\n", stale: false, missing: false },
    ]);
  });

  it("says that a file changed since it was indexed", () => {
    indexed("src/x.ts", "old\n");
    writeFileSync(join(projectRoot, "src/x.ts"), "modified\n");
    const [match] = withSource(db, [makeMatch("src/x.ts", 1, 1)], projectRoot);
    expect(match).toMatchObject({ source: "modified", stale: true });
  });

  it("gives no source for a missing file or one outside the project", () => {
    const outside = mkdtempSync(join(tmpdir(), "show-engine-outside-"));
    try {
      writeFileSync(join(outside, "x.ts"), "secret\n");
      const files = [
        "src/nope.ts",
        relative(projectRoot, join(outside, "x.ts")),
      ];
      for (const file of files) {
        const [match] = withSource(db, [makeMatch(file, 1, 1)], projectRoot);
        expect(match).toMatchObject({
          source: undefined,
          stale: true,
          missing: true,
        });
      }
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("reads a file once for all its symbols", () => {
    indexed("src/x.ts", "one\ntwo\n");
    const read = createSourceReader(db, projectRoot);
    expect(read(makeMatch("src/x.ts", 1, 1)).source).toBe("one");
    rmSync(join(projectRoot, "src/x.ts"));
    expect(read(makeMatch("src/x.ts", 2, 2)).source).toBe("two");
  });
});

describe("getIndexedContentHash", () => {
  it("returns the stored hash for an indexed path", () => {
    const fresh = openCodemapDatabase(":memory:");
    createTables(fresh);
    fresh.run(
      "INSERT INTO files (path, content_hash, size, line_count, language, last_modified, indexed_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ["src/a.ts", "abc123", 10, 1, "ts", 1, 1],
    );
    expect(getIndexedContentHash(fresh, "src/a.ts")).toBe("abc123");
    expect(getIndexedContentHash(fresh, "src/missing.ts")).toBeUndefined();
    fresh.close();
  });
});
