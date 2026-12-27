import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createTables } from "../db";
import type { CodemapDatabase } from "../db";
import { openCodemapDatabase } from "../sqlite-db";
import { findImpact } from "./impact-answer";

let db: CodemapDatabase;

function seedFile(path: string, hash = "h") {
  db.run(
    "INSERT INTO files (path, content_hash, size, line_count, language, last_modified, indexed_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [path, hash, 100, 30, "ts", 1, 1],
  );
}

function seedSymbol(name: string, file: string, kind = "function") {
  db.run(
    `INSERT INTO symbols (file_path, name, kind, line_start, line_end, signature, is_exported, is_default_export)
     VALUES (?, ?, ?, 1, 10, ?, 0, 0)`,
    [file, name, kind, `${kind} ${name}()`],
  );
}

function seedCall(file: string, caller: string, callee: string) {
  db.run(
    "INSERT INTO calls (file_path, caller_name, caller_scope, callee_name, line_start, column_start, column_end) VALUES (?, ?, ?, ?, 1, 0, 1)",
    [file, caller, "function", callee],
  );
}

function seedDep(from: string, to: string) {
  db.run("INSERT INTO dependencies (from_path, to_path) VALUES (?, ?)", [
    from,
    to,
  ]);
}

function seedImport(file: string, source: string, resolved: string | null) {
  db.run(
    `INSERT INTO imports (file_path, source, resolved_path, specifiers, is_type_only, line_number)
     VALUES (?, ?, ?, '[]', 0, 1)`,
    [file, source, resolved],
  );
}

beforeEach(() => {
  db = openCodemapDatabase(":memory:");
  createTables(db);
});

afterEach(() => {
  db.close();
});

describe("findImpact — symbol target via calls graph", () => {
  beforeEach(() => {
    seedFile("src/a.ts");
    seedFile("src/b.ts");
    seedFile("src/c.ts");
    seedFile("src/d.ts");
    seedSymbol("a", "src/a.ts");
    seedSymbol("b", "src/b.ts");
    seedSymbol("c", "src/c.ts");
    seedSymbol("d", "src/d.ts");
    seedCall("src/a.ts", "a", "b");
    seedCall("src/a.ts", "a", "c");
    seedCall("src/b.ts", "b", "c");
    seedCall("src/c.ts", "c", "d");
  });

  it("picks a deterministic call-site file when the same callee has multiple callers at the same depth", () => {
    seedFile("src/z.ts");
    seedFile("src/x.ts");
    seedSymbol("x", "src/x.ts");
    seedSymbol("z", "src/z.ts");
    seedCall("src/z.ts", "z", "x");
    seedCall("src/a.ts", "a", "x");
    const r = findImpact(db, { target: "x", direction: "up" });
    const callers = r.matches
      .filter((m) => m.depth === 1)
      .map((m) => ({ name: m.name, file_path: m.file_path }))
      .sort((a, b) => String(a.name).localeCompare(String(b.name)));
    expect(callers).toEqual([
      { name: "a", file_path: "src/a.ts" },
      { name: "z", file_path: "src/z.ts" },
    ]);
  });

  it("walks down (callees) from `a` reaches b, c, d", () => {
    const r = findImpact(db, { target: "a", direction: "down" });
    const names = r.matches.map((m) => m.name).sort();
    expect(names).toEqual(["b", "c", "d"]);
    for (const m of r.matches) {
      expect(m.kind).toBe("symbol");
      expect(m.edge).toBe("calls");
      expect(m.direction).toBe("down");
    }
  });

  it("walks up (callers) from `d` reaches c, b, a", () => {
    const r = findImpact(db, { target: "d", direction: "up" });
    const names = r.matches.map((m) => m.name).sort();
    expect(names).toEqual(["a", "b", "c"]);
    for (const m of r.matches) expect(m.edge).toBe("called_by_name");
  });

  it("direction=both unions up + down", () => {
    const r = findImpact(db, { target: "b", direction: "both" });
    const upNames = r.matches
      .filter((m) => m.direction === "up")
      .map((m) => m.name)
      .sort();
    const downNames = r.matches
      .filter((m) => m.direction === "down")
      .map((m) => m.name)
      .sort();
    expect(upNames).toEqual(["a"]);
    expect(downNames).toEqual(["c", "d"]);
  });

  it("dedups same node across both directions (b ↔ c)", () => {
    seedCall("src/c.ts", "c", "b");
    const r = findImpact(db, { target: "b", direction: "both" });
    const cMatches = r.matches.filter((m) => m.name === "c");
    expect(cMatches).toHaveLength(2);
    expect(cMatches.map((m) => m.direction).sort()).toEqual(["down", "up"]);
  });

  it("depth=1 stops at direct neighbours", () => {
    const r = findImpact(db, { target: "a", direction: "down", depth: 1 });
    const names = r.matches.map((m) => m.name).sort();
    expect(names).toEqual(["b", "c"]);
    for (const m of r.matches) expect(m.depth).toBe(1);
    expect(r.summary.terminated_by).toBe("depth");
  });

  it("depth=2 reaches d (via b or via the a→c shortcut)", () => {
    const r = findImpact(db, { target: "a", direction: "down", depth: 2 });
    const names = r.matches.map((m) => m.name).sort();
    expect(names).toEqual(["b", "c", "d"]);
    expect(r.matches.find((m) => m.name === "d")?.depth).toBe(2);
  });

  it("refuses a name that no file has", () => {
    expect(() => findImpact(db, { target: "no-such-symbol" })).toThrow(
      'No indexed file defines "no-such-symbol".',
    );
  });

  it("captures call-site file_path for navigation", () => {
    const r = findImpact(db, { target: "a", direction: "down", depth: 1 });
    const b = r.matches.find((m) => m.name === "b");
    expect(b?.file_path).toBe("src/a.ts");
  });
});

describe("findImpact — cycle detection", () => {
  it("breaks self-loop without infinite recursion", () => {
    seedFile("src/a.ts");
    seedSymbol("a", "src/a.ts");
    seedCall("src/a.ts", "a", "a");
    const r = findImpact(db, { target: "a", direction: "down", depth: 5 });
    expect(r.matches).toEqual([]);
  });

  it("breaks 3-cycle (a → b → c → a)", () => {
    seedFile("src/a.ts");
    seedFile("src/b.ts");
    seedFile("src/c.ts");
    seedSymbol("a", "src/a.ts");
    seedSymbol("b", "src/b.ts");
    seedSymbol("c", "src/c.ts");
    seedCall("src/a.ts", "a", "b");
    seedCall("src/b.ts", "b", "c");
    seedCall("src/c.ts", "c", "a");
    const r = findImpact(db, { target: "a", direction: "down", depth: 10 });
    const names = r.matches.map((m) => m.name).sort();
    expect(names).toEqual(["b", "c"]);
  });

  it("does not treat comma-containing symbol names as prefix matches", () => {
    seedFile("src/a.ts");
    seedFile("src/ab.ts");
    seedFile("src/c.ts");
    seedSymbol("a", "src/a.ts");
    seedSymbol("a,b", "src/ab.ts");
    seedSymbol("c", "src/c.ts");
    seedCall("src/ab.ts", "a,b", "c");
    seedCall("src/a.ts", "a", "c");
    const r = findImpact(db, { target: "c", direction: "up", depth: 3 });
    const names = r.matches.map((m) => m.name).sort();
    expect(names).toEqual(["a", "a,b"]);
  });
});

describe("findImpact — unbounded walk on a cyclic graph", () => {
  beforeEach(() => {
    for (const f of ["src/a.ts", "src/b.ts", "src/m.ts", "src/z.ts"]) {
      seedFile(f);
    }
    seedSymbol("dup", "src/m.ts");
    seedSymbol("dup", "src/z.ts");
    seedCall("src/m.ts", "dup", "near");
    seedCall("src/m.ts", "dup", "side");
    seedCall("src/z.ts", "near", "far");
    seedCall("src/b.ts", "side", "far");
    seedCall("src/a.ts", "far", "near");
    seedCall("src/a.ts", "far", "dup");
    seedCall("src/a.ts", "far", "last");
    seedCall("src/z.ts", "dup", "other");
  });

  const walk = (depth: number, inPath?: string) =>
    findImpact(db, { target: "dup", direction: "down", depth, inPath });

  it("keeps each node at its shortest depth with the first call-site file there", () => {
    const { matches, summary } = walk(0, "src/m.ts");
    expect(matches.map((m) => [m.depth, m.name, m.file_path])).toEqual([
      [1, "near", "src/m.ts"],
      [1, "side", "src/m.ts"],
      [2, "far", "src/b.ts"],
      [3, "last", "src/a.ts"],
    ]);
    expect(summary.max_depth_reached).toBe(3);
    expect(summary.terminated_by).toBe("exhausted");
  });

  it("does not follow the other definition when the walk returns to the target", () => {
    expect(walk(0, "src/m.ts").matches.map((m) => m.name)).not.toContain(
      "other",
    );
    expect(walk(0).matches.map((m) => m.name)).toContain("other");
  });

  it("matches a finite walk that is deep enough to reach everything", () => {
    expect(walk(0).matches).toEqual(walk(50).matches);
  });
});

describe("findImpact — one index version per answer", () => {
  let root: string;
  let path: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "codemap-impact-snapshot-"));
    path = join(root, "index.db");
    db.close();
    db = openCodemapDatabase(path);
    createTables(db);
    for (const f of ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"]) {
      seedFile(f);
    }
    commitOldEdges();
  });

  afterEach(() => {
    db.close();
    db = openCodemapDatabase(":memory:");
    rmSync(root, { recursive: true, force: true });
  });

  function commitEdges(symbolFile: string, edges: [string, string][]) {
    db.transaction(() => {
      for (const table of ["symbols", "calls", "dependencies"]) {
        db.run(`DELETE FROM ${table}`);
      }
      seedSymbol("a", symbolFile);
      for (const [from, to] of edges) {
        seedCall(`src/${from}.ts`, from, to);
        seedDep(`src/${from}.ts`, `src/${to}.ts`);
      }
    })();
  }

  const commitOldEdges = () =>
    commitEdges("src/a.ts", [
      ["a", "b"],
      ["b", "c"],
    ]);
  const commitNewEdges = () =>
    commitEdges("src/d.ts", [
      ["a", "d"],
      ["b", "d"],
    ]);

  for (const target of ["a", "src/a.ts"]) {
    it(`reads ${target} from the old version wherever a commit lands`, () => {
      const reader = openCodemapDatabase(path, true);
      const opts = { target, direction: "down", depth: 0 } as const;
      try {
        const before = findImpact(reader, opts);
        expect(before.matches).toHaveLength(2);

        let reads = 0;
        let commitAfter = Infinity;
        const afterRead = <T>(result: T): T => {
          if (++reads === commitAfter) commitNewEdges();
          return result;
        };
        const observed: CodemapDatabase = {
          ...reader,
          query<T>(sql: string) {
            const statement = reader.query<T>(sql);
            return {
              get: (...params: unknown[]) =>
                afterRead(statement.get(...params)),
              all: (...params: unknown[]) =>
                afterRead(statement.all(...params)),
            };
          },
        };
        findImpact(observed, opts);
        const total = reads;
        expect(total).toBeGreaterThan(2);

        for (commitAfter = 1; commitAfter <= total; commitAfter++) {
          reads = 0;
          expect(findImpact(observed, opts)).toEqual(before);
          expect(findImpact(reader, opts)).not.toEqual(before);
          commitOldEdges();
        }
      } finally {
        reader.close();
      }
    });
  }

  it("answers inside a transaction the caller already opened", () => {
    const reader = openCodemapDatabase(path, true);
    try {
      const expected = findImpact(reader, { target: "a" });
      for (const handle of [reader, db]) {
        const nested = handle.transaction(() =>
          findImpact(handle, { target: "a" }),
        );
        expect(nested()).toEqual(expected);
      }
    } finally {
      reader.close();
    }
  });
});

describe("findImpact — limit", () => {
  it("cuts the list and counts the rest", () => {
    seedFile("src/root.ts");
    seedSymbol("root", "src/root.ts");
    for (let i = 0; i < 10; i++) {
      const file = `src/leaf${i}.ts`;
      seedFile(file);
      seedSymbol(`leaf${i}`, file);
      seedCall("src/root.ts", "root", `leaf${i}`);
    }
    const r = findImpact(db, {
      target: "root",
      direction: "down",
      limit: 3,
    });
    expect(r.matches).toHaveLength(3);
    expect(r.summary).toMatchObject({ nodes: 10, terminated_by: "exhausted" });
    expect(r.answer).toContain("Shown: the nearest 3 of 10 rows");
  });

  it("doesn't call a list complete when many imports lead to no file", () => {
    seedFile("src/root.ts");
    seedFile("src/caller.ts");
    seedSymbol("root", "src/root.ts");
    seedSymbol("caller", "src/caller.ts");
    seedCall("src/caller.ts", "caller", "root");
    for (let i = 0; i < 6; i++) seedImport("src/caller.ts", `./gone${i}`, null);
    const { answer, note } = findImpact(db, {
      target: "root",
      direction: "up",
    });
    expect(answer).toBe(
      "`root` has no certain direct caller. 1 caller calls something with that name that codemap can't resolve, so it may be something else (`by_name`).",
    );
    expect(note).toBe(
      "A caller may be missing: 6 imports of the project lead to no file in the index, such as `./gone0`.",
    );
  });

  it("counts all direct callers, and stops the walk behind them when there are many", () => {
    seedFile("src/root.ts");
    seedSymbol("root", "src/root.ts");
    for (let i = 0; i < 600; i++) {
      const file = `src/${i < 400 ? "many" : "few"}/caller${i}.ts`;
      seedFile(file);
      seedSymbol(`caller${i}`, file);
      seedCall(file, `caller${i}`, "root");
    }
    seedFile("src/behind.ts");
    seedCall("src/behind.ts", "behind", "caller0");
    const r = findImpact(db, { target: "root", direction: "up" });
    expect(r.matches).toHaveLength(50);
    expect(r.summary).toMatchObject({ nodes: 600, terminated_by: "limit" });
    expect(r.answer).toStartWith(
      "`root` has no certain direct caller. 600 callers call something with that name",
    );
    expect(r.answer).toEndWith(
      "Shown: the nearest 50 of at least 600 rows, a higher `limit` shows more.",
    );
    expect(r.folders).toEqual([
      { folder: "src/many", direct: 0, uncertain: 400 },
      { folder: "src/few", direct: 0, uncertain: 200 },
    ]);
  });

  it("does NOT report `limit` when exact-fit", () => {
    seedFile("src/root.ts");
    seedSymbol("root", "src/root.ts");
    for (let i = 0; i < 3; i++) {
      const file = `src/leaf${i}.ts`;
      seedFile(file);
      seedSymbol(`leaf${i}`, file);
      seedCall("src/root.ts", "root", `leaf${i}`);
    }
    const r = findImpact(db, {
      target: "root",
      direction: "down",
      limit: 3,
    });
    expect(r.matches).toHaveLength(3);
    expect(r.summary.terminated_by).toBe("exhausted");
  });
});

describe("findImpact — file target via dependencies graph", () => {
  beforeEach(() => {
    seedFile("src/a.ts");
    seedFile("src/b.ts");
    seedFile("src/c.ts");
    seedDep("src/a.ts", "src/b.ts");
    seedDep("src/b.ts", "src/c.ts");
    seedDep("src/a.ts", "src/c.ts");
  });

  it("walks down (depends_on) from a.ts reaches b.ts, c.ts", () => {
    const r = findImpact(db, { target: "src/a.ts", direction: "down" });
    const paths = r.matches.map((m) => m.file_path).sort();
    expect(paths).toEqual(["src/b.ts", "src/c.ts"]);
    for (const m of r.matches) {
      expect(m.kind).toBe("file");
      expect(m.edge).toBe("depends_on");
    }
  });

  it("walks up (depended_on_by) from c.ts reaches b.ts, a.ts", () => {
    const r = findImpact(db, { target: "src/c.ts", direction: "up" });
    const paths = r.matches.map((m) => m.file_path).sort();
    expect(paths).toEqual(["src/a.ts", "src/b.ts"]);
    for (const m of r.matches) expect(m.edge).toBe("depended_on_by");
  });

  it("file-shaped target without indexed row is still treated as file", () => {
    const r = findImpact(db, {
      target: "src/unknown.ts",
      direction: "down",
    });
    expect(r.target.kind).toBe("file");
    expect(r.matches).toEqual([]);
  });
});

describe("findImpact — file target via imports graph", () => {
  it("walks up (imported_by) honours resolved_path only", () => {
    seedFile("src/a.ts");
    seedFile("src/b.ts");
    seedFile("src/c.ts");
    seedImport("src/a.ts", "./b", "src/b.ts");
    seedImport("src/b.ts", "./c", "src/c.ts");
    seedImport("src/a.ts", "react", null);

    const r = findImpact(db, {
      target: "src/c.ts",
      direction: "up",
      via: "imports",
    });
    const paths = r.matches.map((m) => m.file_path).sort();
    expect(paths).toEqual(["src/a.ts", "src/b.ts"]);
    for (const m of r.matches) expect(m.edge).toBe("imported_by");
  });

  it("walks down (imports) honours resolved_path only", () => {
    seedFile("src/a.ts");
    seedFile("src/b.ts");
    seedImport("src/a.ts", "./b", "src/b.ts");
    seedImport("src/a.ts", "react", null);

    const r = findImpact(db, {
      target: "src/a.ts",
      direction: "down",
      via: "imports",
    });
    expect(r.matches.map((m) => m.file_path)).toEqual(["src/b.ts"]);
    for (const m of r.matches) expect(m.edge).toBe("imports");
  });

  it("keeps a file reached by both backends once, at its shallowest depth", () => {
    seedFile("src/a.ts");
    seedFile("src/b.ts");
    seedFile("src/c.ts");
    seedDep("src/a.ts", "src/b.ts");
    seedDep("src/b.ts", "src/c.ts");
    seedImport("src/a.ts", "./c", "src/c.ts");

    const r = findImpact(db, { target: "src/a.ts", direction: "down" });
    const c = r.matches.filter((m) => m.file_path === "src/c.ts");
    expect(c).toHaveLength(1);
    expect(c[0]?.depth).toBe(1);
    expect(c[0]?.edge).toBe("imports");
  });
});

describe("findImpact — backend selection (--via)", () => {
  beforeEach(() => {
    seedFile("src/a.ts");
    seedFile("src/b.ts");
    seedSymbol("foo", "src/a.ts");
    seedDep("src/a.ts", "src/b.ts");
    seedCall("src/a.ts", "foo", "bar");
  });

  it("via=all on file target uses dependencies + imports (skips calls)", () => {
    const r = findImpact(db, {
      target: "src/a.ts",
      direction: "down",
      via: "all",
    });
    expect(r.via).toEqual(["dependencies", "imports"]);
    expect(r.skipped_backends).toBeUndefined();
  });

  it("via=all on symbol target uses calls only", () => {
    const r = findImpact(db, {
      target: "foo",
      direction: "down",
      via: "all",
    });
    expect(r.via).toEqual(["calls"]);
  });

  it("via=calls on file target lands in skipped_backends", () => {
    const r = findImpact(db, {
      target: "src/a.ts",
      direction: "down",
      via: "calls",
    });
    expect(r.via).toEqual([]);
    expect(r.skipped_backends).toEqual([
      {
        backend: "calls",
        reason: "calls table is symbol-level; target resolved to a file",
      },
    ]);
    expect(r.matches).toEqual([]);
  });

  it("via=dependencies on symbol target lands in skipped_backends", () => {
    const r = findImpact(db, {
      target: "foo",
      direction: "down",
      via: "dependencies",
    });
    expect(r.via).toEqual([]);
    expect(r.skipped_backends?.[0]?.backend).toBe("dependencies");
  });
});

describe("findImpact — target resolution", () => {
  it("treats path with `/` as file even when not indexed", () => {
    const r = findImpact(db, { target: "src/foo.ts", direction: "down" });
    expect(r.target.kind).toBe("file");
  });

  it("treats indexed bare-name file path as file", () => {
    seedFile("CHANGELOG.md");
    const r = findImpact(db, { target: "CHANGELOG.md", direction: "down" });
    expect(r.target.kind).toBe("file");
  });

  it("symbol target collects all defining files", () => {
    seedFile("src/a.ts");
    seedFile("src/b.ts");
    seedSymbol("dup", "src/a.ts");
    seedSymbol("dup", "src/b.ts");
    const r = findImpact(db, { target: "dup", direction: "down" });
    expect(r.target.kind).toBe("symbol");
    expect(r.target.matched_in).toEqual(["src/a.ts", "src/b.ts"]);
  });

  it("name match is case-sensitive (mirrors show-engine §D10)", () => {
    seedFile("src/a.ts");
    seedSymbol("Foo", "src/a.ts");
    expect(() => findImpact(db, { target: "foo" })).toThrow('defines "foo"');
  });
});

describe("findImpact — inPath + homonym scoping", () => {
  beforeEach(() => {
    seedFile("src/a.ts");
    seedFile("src/b.ts");
    seedSymbol("dup", "src/a.ts");
    seedSymbol("dup", "src/b.ts");
    seedSymbol("onlyA", "src/a.ts");
    seedSymbol("onlyB", "src/b.ts");
    seedCall("src/a.ts", "dup", "onlyA");
    seedCall("src/b.ts", "dup", "onlyB");
  });

  it("unscoped homonym unions per-defining-file call graphs", () => {
    const r = findImpact(db, {
      target: "dup",
      direction: "down",
      via: "calls",
    });
    expect(r.matches.map((m) => m.name).sort()).toEqual(["onlyA", "onlyB"]);
  });

  it("inPath scopes homonym to one defining file", () => {
    const r = findImpact(db, {
      target: "dup",
      direction: "down",
      via: "calls",
      inPath: "src/a.ts",
    });
    expect(r.target.matched_in).toEqual(["src/a.ts"]);
    expect(r.matches.map((m) => m.name)).toEqual(["onlyA"]);
  });

  it("unscoped homonym unions per-file graphs for direction=up", () => {
    seedCall("src/a.ts", "callerA", "dup");
    seedCall("src/b.ts", "callerB", "dup");

    const r = findImpact(db, {
      target: "dup",
      direction: "up",
      via: "calls",
    });
    expect(r.matches.map((m) => m.name).sort()).toEqual(["callerA", "callerB"]);
  });

  it("inPath directory prefix scopes homonym definitions", () => {
    seedFile("src/pkg/b.ts");
    seedSymbol("dup", "src/pkg/b.ts");
    seedSymbol("onlyPkg", "src/pkg/b.ts");
    seedCall("src/pkg/b.ts", "dup", "onlyPkg");

    const r = findImpact(db, {
      target: "dup",
      direction: "down",
      via: "calls",
      inPath: "src/pkg",
    });
    expect(r.target.matched_in).toEqual(["src/pkg/b.ts"]);
    expect(r.matches.map((m) => m.name)).toEqual(["onlyPkg"]);
  });
});

describe("findImpact — envelope shape + summary", () => {
  beforeEach(() => {
    seedFile("src/a.ts");
    seedFile("src/b.ts");
    seedSymbol("a", "src/a.ts");
    seedSymbol("b", "src/b.ts");
    seedCall("src/a.ts", "a", "b");
  });

  it("default direction is `both`, default depth is 3", () => {
    const r = findImpact(db, { target: "a" });
    expect(r.direction).toBe("both");
    expect(r.depth_limit).toBe(3);
  });

  it("summary.by_kind counts symbols and files separately", () => {
    seedFile("src/c.ts");
    seedDep("src/a.ts", "src/c.ts");
    const r = findImpact(db, { target: "src/a.ts", direction: "down" });
    expect(r.summary.by_kind).toMatchObject({ file: 1 });
  });

  it("depth=0 (sentinel) walks unbounded but still cycle-detects", () => {
    for (let i = 0; i < 10; i++) {
      seedFile(`src/node${i}.ts`);
      seedSymbol(`node${i}`, `src/node${i}.ts`);
      if (i > 0) {
        seedCall(`src/node${i - 1}.ts`, `node${i - 1}`, `node${i}`);
      }
    }
    const r = findImpact(db, {
      target: "node0",
      direction: "down",
      depth: 0,
    });
    const names = r.matches.map((m) => m.name).sort();
    expect(names).toContain("node9");
  });
});
