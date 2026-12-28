import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";

installCodemapTestTeardown();

import { resolveCodemapConfig } from "../config";
import { closeDb, createTables, insertFile, openDb } from "../db";
import { initCodemap } from "../runtime";
import {
  composeExploreResult,
  composeTraceResult,
  dedupeNames,
  executeCallPath,
} from "./trace-engine";

let benchDir: string;

function seedCallGraph() {
  writeFileSync(
    join(benchDir, "src", "a.ts"),
    "export function foo() {\n  return bar();\n}\nexport function bar() {\n  return 1;\n}\n",
  );
  const db = openDb();
  try {
    createTables(db);
    db.run(
      `INSERT INTO files (path, content_hash, size, line_count, language, last_modified, indexed_at)
       VALUES ('src/a.ts', 'h1', 100, 6, 'typescript', 1, 1)`,
    );
    db.run(
      `INSERT INTO symbols (name, kind, file_path, line_start, line_end, signature, is_exported, parent_name, visibility)
       VALUES ('foo', 'function', 'src/a.ts', 1, 3, 'foo()', 1, NULL, 'export'),
              ('bar', 'function', 'src/a.ts', 4, 6, 'bar()', 1, NULL, 'export')`,
    );
    db.run(
      `INSERT INTO calls (file_path, caller_name, caller_scope, callee_name, line_start, column_start, column_end)
       VALUES ('src/a.ts', 'foo', 'foo', 'bar', 2, 0, 0)`,
    );
  } finally {
    closeDb(db);
  }
}

beforeEach(() => {
  benchDir = mkdtempSync(join(tmpdir(), "trace-engine-"));
  mkdirSync(join(benchDir, "src"), { recursive: true });
  initCodemap(resolveCodemapConfig(benchDir, undefined));
});

afterEach(() => {
  rmSync(benchDir, { recursive: true, force: true });
});

describe("executeCallPath", () => {
  it("returns hop rows for a connected call graph", () => {
    seedCallGraph();
    const r = executeCallPath({ root: benchDir, from: "foo", to: "bar" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.rows).toEqual([
      expect.objectContaining({
        file_path: "src/a.ts",
        caller_name: "foo",
        callee_name: "bar",
        line_start: 2,
        hop: 1,
        via: "calls",
      }),
    ]);
  });

  it("returns empty path when no route exists", () => {
    seedCallGraph();
    const r = executeCallPath({ root: benchDir, from: "bar", to: "foo" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.rows).toEqual([]);
  });
});

describe("composeTraceResult", () => {
  it("attaches snippets for call hops", () => {
    seedCallGraph();
    const path = executeCallPath({ root: benchDir, from: "foo", to: "bar" });
    expect(path.ok).toBe(true);
    if (!path.ok) return;
    const composed = composeTraceResult({
      root: benchDir,
      from: "foo",
      to: "bar",
      path: path.rows,
    });
    expect(composed.path).toHaveLength(1);
    expect(composed.snippets.length).toBeGreaterThanOrEqual(1);
    expect(composed.snippets[0]?.source).toContain("bar");
    expect(composed.truncated).toBe(false);
  });
});

describe("composeExploreResult", () => {
  it("merges neighborhoods for multiple names", () => {
    seedCallGraph();
    const r = composeExploreResult({ root: benchDir, names: ["foo", "bar"] });
    expect(r.names).toEqual(["foo", "bar"]);
    expect(r.rows.length).toBeGreaterThan(0);
  });
});

function seedHomonymGraph() {
  writeFileSync(
    join(benchDir, "src", "a.ts"),
    "export function helper() {\n  return onlyA();\n}\nfunction onlyA() {\n  return 1;\n}\n",
  );
  writeFileSync(
    join(benchDir, "src", "b.ts"),
    "export function helper() {\n  return onlyB();\n}\nfunction onlyB() {\n  return 2;\n}\n",
  );
  const db = openDb();
  try {
    createTables(db);
    db.run(
      `INSERT INTO files (path, content_hash, size, line_count, language, last_modified, indexed_at)
       VALUES ('src/a.ts', 'h1', 100, 6, 'typescript', 1, 1),
              ('src/b.ts', 'h2', 100, 6, 'typescript', 1, 1)`,
    );
    db.run(
      `INSERT INTO symbols (name, kind, file_path, line_start, line_end, signature, is_exported, parent_name, visibility)
       VALUES ('helper', 'function', 'src/a.ts', 1, 3, 'helper()', 1, NULL, 'export'),
              ('onlyA', 'function', 'src/a.ts', 4, 6, 'onlyA()', 0, NULL, NULL),
              ('helper', 'function', 'src/b.ts', 1, 3, 'helper()', 1, NULL, 'export'),
              ('onlyB', 'function', 'src/b.ts', 4, 6, 'onlyB()', 0, NULL, NULL)`,
    );
    db.run(
      `INSERT INTO calls (file_path, caller_name, caller_scope, callee_name, line_start, column_start, column_end)
       VALUES ('src/a.ts', 'helper', 'helper', 'onlyA', 2, 0, 0),
              ('src/b.ts', 'helper', 'helper', 'onlyB', 2, 0, 0)`,
    );
  } finally {
    closeDb(db);
  }
}

describe("composeExploreResult", () => {
  it("shows the source of the asked name", () => {
    seedCallGraph();
    const r = composeExploreResult({ root: benchDir, names: ["bar"] });
    expect(r.rows.map(({ name, edge }) => `${edge} ${name}`)).toEqual([
      "called_by_name foo",
    ]);
    expect(r.snippets.map(({ name, source }) => [name, source])).toEqual([
      ["bar", "export function bar() {\n  return 1;\n}"],
    ]);
  });

  it("cuts a definition that is too long, and leaves room for the next", () => {
    const line = '  say("\\t", "\\n");\n';
    const long = `export function foo() {\n${line.repeat(10_000)}}`;
    const short = "export function bar() {}";
    writeFileSync(join(benchDir, "src/a.ts"), `${long}\n${short}\n`);
    const db = openDb();
    try {
      createTables(db);
      db.run(
        `INSERT INTO files (path, content_hash, size, line_count, language, last_modified, indexed_at)
         VALUES ('src/a.ts', 'h1', 1, 10003, 'typescript', 1, 1)`,
      );
      db.run(
        `INSERT INTO symbols (name, kind, file_path, line_start, line_end, signature)
         VALUES ('foo', 'function', 'src/a.ts', 1, 10002, 'foo()'),
                ('bar', 'function', 'src/a.ts', 10003, 10003, 'bar()')`,
      );
    } finally {
      closeDb(db);
    }
    const answer = composeExploreResult({
      root: benchDir,
      names: ["foo", "bar"],
      budgetChars: 20_000,
    });
    const [foo, bar] = answer.snippets;
    expect(foo).toMatchObject({ name: "foo", source_truncated: true });
    expect(long).toStartWith(foo!.source!);
    expect(JSON.stringify(foo).length).toBeGreaterThan(9_950);
    expect(JSON.stringify(foo).length).toBeLessThanOrEqual(10_000);
    expect(bar).toMatchObject({ name: "bar", source: short });
    expect(bar).not.toHaveProperty("source_truncated");
    expect(answer.truncation).toMatchObject({
      snippets: true,
      message: expect.stringContaining("1 of 2 whole snippets"),
    });
  });

  it("keeps to the definitions in one place", () => {
    seedHomonymGraph();
    const helper = (inPath?: string) => {
      const r = composeExploreResult({
        root: benchDir,
        names: ["helper"],
        inPath,
      });
      return {
        rows: r.rows.map(({ name }) => name),
        definitions: r.snippets
          .filter(({ name }) => name === "helper")
          .map(({ file_path }) => file_path),
      };
    };
    expect(helper("src/a.ts")).toEqual({
      rows: ["onlyA"],
      definitions: ["src/a.ts"],
    });
    expect(helper().definitions).toEqual(["src/a.ts", "src/b.ts"]);
  });

  it("says which name has no definition", () => {
    seedCallGraph();
    const warning = (names: string[]) =>
      composeExploreResult({ root: benchDir, names }).warning;
    expect(warning(["foo"])).toBeUndefined();
    expect(warning(["foo", "nope", "gone"])).toBe(
      'No definition of "nope", "gone" in the index.',
    );
    expect(
      composeExploreResult({
        root: benchDir,
        names: ["foo"],
        inPath: "src/b.ts",
      }),
    ).toMatchObject({
      rows: [],
      snippets: [],
      warning: 'No definition of "foo" in src/b.ts.',
    });
  });
});

function seedCrossFileCallGraph() {
  writeFileSync(
    join(benchDir, "src", "a.ts"),
    "import { bar } from './b';\nexport function foo() {\n  return bar();\n}\n",
  );
  writeFileSync(
    join(benchDir, "src", "b.ts"),
    "export function bar() {\n  return 1;\n}\n",
  );
  const db = openDb();
  try {
    createTables(db);
    db.run(
      `INSERT INTO files (path, content_hash, size, line_count, language, last_modified, indexed_at)
       VALUES ('src/a.ts', 'h1', 100, 4, 'typescript', 1, 1),
              ('src/b.ts', 'h2', 100, 3, 'typescript', 1, 1)`,
    );
    db.run(
      `INSERT INTO symbols (name, kind, file_path, line_start, line_end, signature, is_exported, parent_name, visibility)
       VALUES ('foo', 'function', 'src/a.ts', 2, 4, 'foo()', 1, NULL, 'export'),
              ('bar', 'function', 'src/b.ts', 1, 3, 'bar()', 1, NULL, 'export')`,
    );
    db.run(
      `INSERT INTO calls (file_path, caller_name, caller_scope, callee_name, line_start, column_start, column_end)
       VALUES ('src/a.ts', 'foo', 'foo', 'bar', 3, 0, 0)`,
    );
  } finally {
    closeDb(db);
  }
}

describe("dedupeNames", () => {
  it("preserves order and drops duplicates", () => {
    expect(dedupeNames(["foo", "bar", "foo"])).toEqual(["foo", "bar"]);
  });
});

describe("composeTraceResult cross-file", () => {
  it("resolves callee snippets from another file", () => {
    seedCrossFileCallGraph();
    const path = executeCallPath({ root: benchDir, from: "foo", to: "bar" });
    expect(path.ok).toBe(true);
    if (!path.ok) return;
    const composed = composeTraceResult({
      root: benchDir,
      from: "foo",
      to: "bar",
      path: path.rows,
    });
    expect(
      composed.snippets.some(
        (s) => s.name === "bar" && s.file_path === "src/b.ts",
      ),
    ).toBe(true);
  });

  it("sets truncated when snippet budget is tiny", () => {
    seedCallGraph();
    const path = executeCallPath({ root: benchDir, from: "foo", to: "bar" });
    expect(path.ok).toBe(true);
    if (!path.ok) return;
    const composed = composeTraceResult({
      root: benchDir,
      from: "foo",
      to: "bar",
      path: path.rows,
      budgetChars: 1,
    });
    expect(composed.truncated).toBe(true);
    expect(composed.truncation?.snippets).toBe(true);
  });
});

describe("composeExploreResult dedupe", () => {
  it("dedupes duplicate seed names", () => {
    seedCallGraph();
    const r = composeExploreResult({ root: benchDir, names: ["foo", "foo"] });
    expect(r.names).toEqual(["foo"]);
  });

  it.each([
    [0, 45_000],
    [500, 30_000],
    [5000, 18_000],
  ])("limits the whole answer with %i more files", (files, limit) => {
    seedWideCallGraph(400);
    const db = openDb();
    try {
      seedBulkFiles(db, files);
    } finally {
      closeDb(db);
    }
    const r = composeExploreResult({ root: benchDir, names: ["hub"] });
    const { length } = JSON.stringify(r);
    expect(length).toBeGreaterThan(limit / 2);
    expect(length).toBeLessThan(limit + 1_000);
    expect(r.truncation?.rows).toBe(true);
  });
});

function seedBulkFiles(db: ReturnType<typeof openDb>, count: number): void {
  for (let i = 0; i < count; i++) {
    insertFile(db, {
      path: `src/bulk/${i}.ts`,
      content_hash: `hb${i}`,
      size: 1,
      line_count: 1,
      language: "typescript",
      last_modified: 1,
      indexed_at: 1,
    });
  }
}

function seedWideCallGraph(calleeCount: number): void {
  const bodyLines = [`export function hub() {`];
  for (let i = 0; i < calleeCount; i++) {
    bodyLines.push(`  fn${i}();`);
  }
  bodyLines.push("}");
  for (let i = 0; i < calleeCount; i++) {
    bodyLines.push(`export function fn${i}() { return ${i}; }`);
  }
  writeFileSync(join(benchDir, "src", "wide.ts"), `${bodyLines.join("\n")}\n`);

  const db = openDb();
  try {
    createTables(db);
    db.run(
      `INSERT INTO files (path, content_hash, size, line_count, language, last_modified, indexed_at)
       VALUES ('src/wide.ts', 'hw', 500, ${calleeCount + 3}, 'typescript', 1, 1)`,
    );
    const symbolValues: string[] = [
      "('hub', 'function', 'src/wide.ts', 1, 2, 'hub()', 1, NULL, 'export')",
    ];
    for (let i = 0; i < calleeCount; i++) {
      const line = 3 + i;
      symbolValues.push(
        `('fn${i}', 'function', 'src/wide.ts', ${line}, ${line}, 'fn${i}()', 1, NULL, 'export')`,
      );
    }
    db.run(
      `INSERT INTO symbols (name, kind, file_path, line_start, line_end, signature, is_exported, parent_name, visibility)
       VALUES ${symbolValues.join(",")}`,
    );
    const callValues: string[] = [];
    for (let i = 0; i < calleeCount; i++) {
      callValues.push(`('src/wide.ts', 'hub', 'hub', 'fn${i}', 2, 0, 0)`);
    }
    db.run(
      `INSERT INTO calls (file_path, caller_name, caller_scope, callee_name, line_start, column_start, column_end)
       VALUES ${callValues.join(",")}`,
    );
  } finally {
    closeDb(db);
  }
}

describe("adaptive output budgets", () => {
  it("composeTraceResult uses adaptive snippet budget when budgetChars omitted", () => {
    seedLongSnippetCallGraph();
    const db = openDb();
    try {
      seedBulkFiles(db, 5999);
    } finally {
      closeDb(db);
    }
    const path = executeCallPath({ root: benchDir, from: "foo", to: "bar" });
    expect(path.ok).toBe(true);
    if (!path.ok) return;
    const adaptive = composeTraceResult({
      root: benchDir,
      from: "foo",
      to: "bar",
      path: path.rows,
    });
    const explicit = composeTraceResult({
      root: benchDir,
      from: "foo",
      to: "bar",
      path: path.rows,
      budgetChars: 15_000,
    });
    expect(adaptive.truncated).toBe(true);
    expect(explicit.truncated).toBe(false);
  });

  it("composeExploreResult uses adaptive budget when budgetChars omitted", () => {
    seedLongSnippetCallGraph(20_000);
    const db = openDb();
    try {
      seedBulkFiles(db, 5999);
    } finally {
      closeDb(db);
    }
    const adaptive = composeExploreResult({
      root: benchDir,
      names: ["foo", "bar"],
    });
    const explicit = composeExploreResult({
      root: benchDir,
      names: ["foo", "bar"],
      budgetChars: 45_000,
    });
    expect(adaptive.truncation?.snippets).toBe(true);
    expect(explicit.truncation?.snippets).toBeUndefined();
  });
});

function seedLongSnippetCallGraph(padding = 4000): void {
  const pad = (label: string) => `  // ${label}${"x".repeat(padding)}\n`;
  writeFileSync(
    join(benchDir, "src", "a.ts"),
    `export function foo() {\n${pad("foo")}  return bar();\n}\nexport function bar() {\n${pad("bar")}  return 1;\n}\n`,
  );
  const db = openDb();
  try {
    createTables(db);
    db.run(
      `INSERT INTO files (path, content_hash, size, line_count, language, last_modified, indexed_at)
       VALUES ('src/a.ts', 'h1', 9000, 6, 'typescript', 1, 1)`,
    );
    db.run(
      `INSERT INTO symbols (name, kind, file_path, line_start, line_end, signature, is_exported, parent_name, visibility)
       VALUES ('foo', 'function', 'src/a.ts', 1, 3, 'foo()', 1, NULL, 'export'),
              ('bar', 'function', 'src/a.ts', 4, 6, 'bar()', 1, NULL, 'export')`,
    );
    db.run(
      `INSERT INTO calls (file_path, caller_name, caller_scope, callee_name, line_start, column_start, column_end)
       VALUES ('src/a.ts', 'foo', 'foo', 'bar', 2, 0, 0)`,
    );
  } finally {
    closeDb(db);
  }
}
