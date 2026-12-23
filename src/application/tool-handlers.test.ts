import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { execSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { z } from "zod";

import { resolveCodemapConfig } from "../config";
import { closeDb, createTables, insertFile, openDb, setMeta } from "../db";
import { upsertQueryBaseline } from "../db";
import { hashContent } from "../hash";
import { configureResolver } from "../resolver";
import { getDatabasePath, initCodemap } from "../runtime";
import {
  writeRenameMarkerRecipe,
  writeSymbolsByKindRecipe,
} from "../test-helpers/project-recipe";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";
import { affectedTestsScope } from "./affected-tests-query";
import { gitSpawnEnv } from "./audit-worktree";
import { computeEvidenceHash } from "./decision-surface";
import {
  META_COVERAGE_FILES,
  META_COVERAGE_STATE,
  readIndexCoverage,
} from "./index-coverage";
import { _resetRecipesCacheForTests } from "./query-recipes";
import {
  applyRowsArgsSchema,
  handleApply,
  handleApplyDiffInput,
  handleApplyRows,
  handleContext,
  handleImpact,
  handleIngestCoverage,
  handleQuery,
  withPreparedQuery,
  handleQueryRecipe,
  handleShow,
  handleSnippet,
  handleValidate,
} from "./tool-handlers";

installCodemapTestTeardown();

let projectRoot: string;

beforeEach(() => {
  projectRoot = mkdtempSync(join(tmpdir(), "tool-handlers-"));
  mkdirSync(join(projectRoot, "src"), { recursive: true });
  initCodemap(resolveCodemapConfig(projectRoot, undefined));
  const db = openDb();
  try {
    createTables(db);
    db.run(
      "INSERT INTO files (path, content_hash, size, line_count, language, last_modified, indexed_at) VALUES ('src/query.ts', ?, 10, 1, 'typescript', 1, 1)",
      [hashContent("export function runQuery() {}\n")],
    );
    db.run(
      "INSERT INTO symbols (file_path, name, kind, line_start, line_end, signature, is_exported, is_default_export, members, doc_comment, value, parent_name, visibility, complexity, name_column_start) VALUES ('src/query.ts', 'runQuery', 'function', 1, 1, 'runQuery()', 1, 0, NULL, NULL, NULL, NULL, NULL, 1, 16)",
    );
  } finally {
    closeDb(db);
  }
});

afterEach(() => {
  rmSync(projectRoot, { recursive: true, force: true });
});

describe("handleQuery baseline", () => {
  it("diffs against a saved baseline", () => {
    const db = openDb();
    try {
      upsertQueryBaseline(db, {
        name: "pre",
        recipe_id: null,
        sql: "SELECT name FROM symbols",
        rows_json: JSON.stringify([]),
        row_count: 0,
        git_ref: null,
        created_at: 1,
      });
    } finally {
      closeDb(db);
    }
    const result = handleQuery(
      {
        sql: "SELECT name FROM symbols",
        baseline: "pre",
        summary: true,
      },
      projectRoot,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.payload).toMatchObject({
      baseline: { name: "pre" },
      added: 1,
      removed: 0,
    });
  });

  it("rejects baseline + format=sarif", () => {
    const result = handleQuery(
      { sql: "SELECT 1", baseline: "pre", format: "sarif" },
      projectRoot,
    );
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining("cannot be combined with format=sarif"),
    });
  });

  it("format=codeclimate returns GitLab-shaped JSON array", () => {
    const result = handleQuery(
      {
        sql: "SELECT file_path, line_start, name FROM symbols",
        format: "codeclimate",
      },
      projectRoot,
    );
    expect(result.ok).toBe(true);
    if (!result.ok || result.format !== "codeclimate") return;
    const issues = JSON.parse(result.payload);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      check_name: "adhoc",
      severity: "minor",
      location: { path: "src/query.ts", lines: { begin: 1 } },
    });
  });

  it("format=badge returns markdown summary", () => {
    const result = handleQuery(
      {
        sql: "SELECT file_path, line_start, name FROM symbols",
        format: "badge",
      },
      projectRoot,
    );
    expect(result).toMatchObject({
      ok: true,
      format: "badge",
      payload: "codemap: 1 issue",
      badgeStyle: "markdown",
    });
  });

  it("format=badge badge_style=json returns codemap-badge/v1", () => {
    const result = handleQuery(
      {
        sql: "SELECT file_path, line_start, name FROM symbols",
        format: "badge",
        badge_style: "json",
      },
      projectRoot,
    );
    expect(result.ok).toBe(true);
    if (!result.ok || result.format !== "badge") return;
    expect(result.badgeStyle).toBe("json");
    expect(JSON.parse(result.payload)).toMatchObject({
      schema: "codemap-badge/v1",
      count: 1,
      status: "fail",
    });
  });

  it("rejects badge_style without format=badge", () => {
    const result = handleQuery(
      { sql: "SELECT 1", format: "sarif", badge_style: "json" },
      projectRoot,
    );
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining(
        "badge_style is only valid with format=badge",
      ),
    });
  });

  it("rejects badge_style=json when format is omitted", () => {
    const result = handleQuery(
      { sql: "SELECT 1", badge_style: "json" },
      projectRoot,
    );
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining(
        "badge_style is only valid with format=badge",
      ),
    });
  });

  it("rejects format=codeclimate + summary", () => {
    const result = handleQuery(
      {
        sql: "SELECT file_path FROM symbols",
        format: "codeclimate",
        summary: true,
      },
      projectRoot,
    );
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining("cannot be combined with summary"),
    });
  });

  it("rejects format=badge + group_by", () => {
    const result = handleQuery(
      {
        sql: "SELECT file_path FROM symbols",
        format: "badge",
        group_by: "directory",
      },
      projectRoot,
    );
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining("cannot be combined with group_by"),
    });
  });

  it("rejects baseline + format=codeclimate", () => {
    const result = handleQuery(
      { sql: "SELECT 1", baseline: "pre", format: "codeclimate" },
      projectRoot,
    );
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining(
        "cannot be combined with format=codeclimate",
      ),
    });
  });

  it("rejects baseline + format=badge", () => {
    const result = handleQuery(
      { sql: "SELECT 1", baseline: "pre", format: "badge" },
      projectRoot,
    );
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining("cannot be combined with format=badge"),
    });
  });

  it("rejects format=codeclimate + group_by", () => {
    const result = handleQuery(
      {
        sql: "SELECT file_path FROM symbols",
        format: "codeclimate",
        group_by: "directory",
      },
      projectRoot,
    );
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining("cannot be combined with group_by"),
    });
  });

  it("emits stderr warning for aggregate rows with format=codeclimate", () => {
    const stderr = spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = handleQuery(
        {
          sql: "SELECT COUNT(*) AS count FROM symbols",
          format: "codeclimate",
        },
        projectRoot,
      );
      expect(result.ok).toBe(true);
      if (!result.ok || result.format !== "codeclimate") return;
      expect(JSON.parse(result.payload)).toEqual([]);
      expect(stderr.mock.calls[0]?.[0]).toContain("codeclimate");
    } finally {
      stderr.mockRestore();
    }
  });

  it("handleQueryRecipe format=codeclimate uses recipe check_name", () => {
    const result = handleQueryRecipe(
      { recipe: "fan-in", format: "codeclimate" },
      projectRoot,
    );
    expect(result.ok).toBe(true);
    if (!result.ok || result.format !== "codeclimate") return;
    const issues = JSON.parse(result.payload) as Array<{ check_name: string }>;
    if (issues.length > 0) {
      expect(issues[0]?.check_name).toBe("fan-in");
    }
  });

  it("rejects baseline + group_by", () => {
    const result = handleQuery(
      { sql: "SELECT 1", baseline: "pre", group_by: "directory" },
      projectRoot,
    );
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining("cannot be combined with group_by"),
    });
  });

  it("returns 404 for missing baseline", () => {
    const result = handleQuery(
      { sql: "SELECT 1", baseline: "missing-baseline" },
      projectRoot,
    );
    expect(result).toMatchObject({
      ok: false,
      status: 404,
      error: expect.stringContaining('no baseline named "missing-baseline"'),
    });
  });

  it("returns 400 for corrupt baseline rows_json", () => {
    const db = openDb();
    try {
      upsertQueryBaseline(db, {
        name: "bad",
        recipe_id: null,
        sql: "SELECT 1",
        rows_json: "not-json",
        row_count: 0,
        git_ref: null,
        created_at: 1,
      });
    } finally {
      closeDb(db);
    }
    const result = handleQuery(
      { sql: "SELECT 1", baseline: "bad" },
      projectRoot,
    );
    expect(result).toMatchObject({
      ok: false,
      status: 400,
      error: expect.stringContaining("corrupt rows_json"),
    });
  });
});

describe("handleQueryRecipe baseline", () => {
  beforeEach(() => {
    writeSymbolsByKindRecipe(projectRoot);
    _resetRecipesCacheForTests();
  });

  it("diffs recipe rows with the actions next to added", () => {
    const db = openDb();
    try {
      upsertQueryBaseline(db, {
        name: "funcs",
        recipe_id: "symbols-by-kind",
        sql: "SELECT name FROM symbols WHERE kind = 'function'",
        rows_json: JSON.stringify([]),
        row_count: 0,
        git_ref: null,
        created_at: 1,
      });
    } finally {
      closeDb(db);
    }
    const result = handleQueryRecipe(
      {
        recipe: "symbols-by-kind",
        params: { kind: "function", name_pattern: "%Query%" },
        baseline: "funcs",
      },
      projectRoot,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const payload = result.payload as {
      actions?: unknown[];
      added: Array<{ name: string }>;
    };
    expect(payload.added).toHaveLength(1);
    expect(payload.added[0]).not.toHaveProperty("actions");
    expect(payload.actions).toEqual([
      expect.objectContaining({ type: "inspect-symbols" }),
    ]);
  });

  it("returns 404 for missing baseline", () => {
    const result = handleQueryRecipe(
      {
        recipe: "symbols-by-kind",
        params: { kind: "function", name_pattern: "%Query%" },
        baseline: "missing-baseline",
      },
      projectRoot,
    );
    expect(result).toMatchObject({
      ok: false,
      status: 404,
      error: expect.stringContaining('no baseline named "missing-baseline"'),
    });
  });

  it("rejects baseline + group_by", () => {
    const result = handleQueryRecipe(
      {
        recipe: "symbols-by-kind",
        baseline: "funcs",
        group_by: "directory",
      },
      projectRoot,
    );
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining("cannot be combined with group_by"),
    });
  });
});

describe("handleIngestCoverage", () => {
  it("returns error when path is missing on disk", async () => {
    const result = await handleIngestCoverage(
      { path: "no-such/coverage-final.json" },
      projectRoot,
    );
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining("path not found"),
    });
  });

  it("ingests istanbul artifact successfully", async () => {
    const db = openDb();
    try {
      insertFile(db, {
        path: "src/lib/cache.ts",
        content_hash: "h2",
        size: 1,
        line_count: 100,
        language: "typescript",
        last_modified: 0,
        indexed_at: 0,
      });
      db.run(
        "INSERT INTO symbols (file_path, name, kind, line_start, line_end, signature, is_exported, is_default_export, members, doc_comment, value, parent_name, visibility, complexity, body_line_count) VALUES ('src/lib/cache.ts', 'get', 'function', 9, 15, 'get(): void', 1, 0, NULL, NULL, NULL, NULL, NULL, 1, 7)",
      );
    } finally {
      closeDb(db);
    }

    const coverageDir = join(projectRoot, "coverage");
    mkdirSync(coverageDir);
    writeFileSync(
      join(coverageDir, "coverage-final.json"),
      JSON.stringify({
        [`${projectRoot}/src/lib/cache.ts`]: {
          path: `${projectRoot}/src/lib/cache.ts`,
          statementMap: {
            "0": {
              start: { line: 10, column: 0 },
              end: { line: 10, column: 1 },
            },
          },
          s: { "0": 1 },
        },
      }),
    );

    const result = await handleIngestCoverage(
      { path: "coverage/coverage-final.json" },
      projectRoot,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.payload).toMatchObject({
      format: "istanbul",
      ingested: { symbols: 1 },
    });
  });

  it("ingests v8 runtime directory when runtime is true", async () => {
    const db = openDb();
    try {
      insertFile(db, {
        path: "src/lib/cache.ts",
        content_hash: "h2",
        size: 1,
        line_count: 3,
        language: "typescript",
        last_modified: 0,
        indexed_at: 0,
      });
      db.run(
        "INSERT INTO symbols (file_path, name, kind, line_start, line_end, signature, is_exported, is_default_export, members, doc_comment, value, parent_name, visibility, complexity, body_line_count) VALUES ('src/lib/cache.ts', 'get', 'function', 1, 3, 'get(): void', 1, 0, NULL, NULL, NULL, NULL, NULL, 1, 3)",
      );
    } finally {
      closeDb(db);
    }

    const source = "export function get() {\n  return 1;\n}\n";
    mkdirSync(join(projectRoot, "src/lib"), { recursive: true });
    writeFileSync(join(projectRoot, "src/lib/cache.ts"), source);
    const dir = join(projectRoot, "v8-runtime");
    mkdirSync(dir);
    const { pathToFileURL } = await import("node:url");
    writeFileSync(
      join(dir, "coverage-1.json"),
      JSON.stringify({
        result: [
          {
            scriptId: "1",
            url: pathToFileURL(
              join(projectRoot, "src/lib/cache.ts"),
            ).toString(),
            functions: [
              {
                functionName: "get",
                isBlockCoverage: true,
                ranges: [
                  { startOffset: 0, endOffset: source.length, count: 1 },
                ],
              },
            ],
          },
        ],
      }),
    );

    const result = await handleIngestCoverage(
      { path: "v8-runtime", runtime: true },
      projectRoot,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.payload).toMatchObject({
      format: "v8",
      ingested: { symbols: 1 },
    });
  });

  it("returns error for malformed istanbul JSON", async () => {
    const coverageDir = join(projectRoot, "coverage");
    mkdirSync(coverageDir);
    writeFileSync(join(coverageDir, "coverage-final.json"), "{not-json");

    const result = await handleIngestCoverage(
      { path: "coverage/coverage-final.json" },
      projectRoot,
    );
    expect(result).toMatchObject({
      ok: false,
      error: expect.any(String),
    });
  });
});

describe("handleQueryRecipe params", () => {
  beforeEach(() => {
    writeSymbolsByKindRecipe(projectRoot);
    _resetRecipesCacheForTests();
  });

  it("binds nested params object for query_recipe", () => {
    const result = handleQueryRecipe(
      {
        recipe: "symbols-by-kind",
        params: { kind: "function", name_pattern: "%Query%" },
      },
      projectRoot,
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.payload).toEqual([
        {
          name: "runQuery",
          kind: "function",
          file_path: "src/query.ts",
          line_start: 1,
          signature: "runQuery()",
        },
      ]);
      expect(result).toMatchObject({
        actions: [
          {
            type: "inspect-symbols",
            description:
              "Review matching symbols and narrow with kind / name_pattern if needed.",
          },
        ],
      });
    }
  });

  it("returns validation error for missing required params", () => {
    const result = handleQueryRecipe(
      {
        recipe: "symbols-by-kind",
        params: { kind: "function" },
      },
      projectRoot,
    );
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining('missing required param "name_pattern"'),
    });
  });
});

describe("handleShow / handleSnippet — field-qualified query", () => {
  it("show query zero-match returns {matches:[]} not error", async () => {
    const result = await handleShow(
      { query: "name:NoSuchSymbol" },
      projectRoot,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.payload).toEqual({ matches: [] });
  });

  it("show with_fts on empty source_fts returns warning", async () => {
    const result = await handleShow(
      { query: "freeTextToken", with_fts: true },
      projectRoot,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const payload = result.payload as { matches: unknown[]; warning?: string };
    expect(payload.matches).toEqual([]);
    expect(payload.warning).toContain("source_fts is empty");
  });

  it("snippet query zero-match returns {matches:[]} not error", async () => {
    const result = await handleSnippet(
      { query: "name:NoSuchSymbol" },
      projectRoot,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.payload).toEqual({ matches: [] });
  });
});

describe("handleApply", () => {
  it("returns 404 for an unknown recipe", async () => {
    const result = await handleApply(
      { recipe: "no-such-recipe-id", dry_run: true },
      projectRoot,
    );
    expect(result).toMatchObject({
      ok: false,
      status: 404,
      error: expect.stringContaining("unknown recipe"),
    });
  });

  it("rejects a write request without yes (Q6 — non-TTY transports)", async () => {
    const result = await handleApply(
      {
        recipe: "rename-preview",
        params: { old: "runQuery", new: "runQry" },
      },
      projectRoot,
    );
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining("yes: true"),
    });
  });

  it("rejects dry_run + yes as mutually exclusive", async () => {
    const result = await handleApply(
      {
        recipe: "rename-preview",
        params: { old: "runQuery", new: "runQry" },
        dry_run: true,
        yes: true,
      },
      projectRoot,
    );
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining("mutually exclusive"),
    });
  });

  it("returns the dry-run envelope shape on a parametrised recipe", async () => {
    // Realpath the project root so oxc-resolver's symlink-derefed
    // resolved_path aligns with the indexed file paths (mirrors the
    // CLI integration test).
    const realRoot = realpathSync(projectRoot);
    // Write the actual source file the indexed symbol points at so
    // phase-1 can read it when the recipe row resolves.
    writeFileSync(
      join(realRoot, "src", "query.ts"),
      "export function runQuery() {}\n",
      "utf8",
    );
    const result = await handleApply(
      {
        recipe: "rename-preview",
        params: { old: "runQuery", new: "runQry", kind: "function" },
        dry_run: true,
      },
      realRoot,
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      const payload = result.payload as Record<string, unknown>;
      expect(payload.mode).toBe("dry-run");
      expect(payload.applied).toBe(false);
      expect(payload.summary).toMatchObject({
        rows: 1,
        rows_applied: 0,
      });
      // Disk untouched.
      expect(readFileSync(join(realRoot, "src", "query.ts"), "utf8")).toBe(
        "export function runQuery() {}\n",
      );
    }
  });

  it("writes disk when yes: true on an auto_fixable recipe", async () => {
    const realRoot = realpathSync(projectRoot);
    writeFileSync(
      join(realRoot, "src", "query.ts"),
      "export function runQuery() {}\n",
      "utf8",
    );
    const result = await handleApply(
      {
        recipe: "rename-preview",
        params: { old: "runQuery", new: "runQry", kind: "function" },
        yes: true,
      },
      realRoot,
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.payload).toMatchObject({ mode: "apply", applied: true });
      expect(readFileSync(join(realRoot, "src", "query.ts"), "utf8")).toBe(
        "export function runQry() {}\n",
      );
    }
  });

  it("names skipped namespace-member uses in the apply payload MCP and HTTP share", async () => {
    const realRoot = realpathSync(projectRoot);
    const libSource = "export function fn(): number {\n  return 1;\n}\n";
    const useSource =
      'import * as L from "./lib";\nexport const b = L!.fn();\n';
    writeFileSync(join(realRoot, "src", "lib.ts"), libSource, "utf8");
    writeFileSync(join(realRoot, "src", "use.ts"), useSource, "utf8");
    configureResolver(realRoot, null);
    const result = await handleApply(
      {
        recipe: "rename-preview",
        params: { old: "fn", new: "renamed", define_in: "src/lib.ts" },
        dry_run: true,
      },
      realRoot,
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      const payload = result.payload as Record<string, unknown>;
      expect(payload.skipped_uses).toEqual([
        { file_path: "src/use.ts", line_start: 2 },
      ]);
    }
  });

  it("refuses a rename to a name in use over MCP and HTTP", async () => {
    const realRoot = realpathSync(projectRoot);
    const source = "export function fn() {}\nexport function other() {}\n";
    writeFileSync(join(realRoot, "src", "lib.ts"), source, "utf8");
    configureResolver(realRoot, null);
    const result = await handleApply(
      {
        recipe: "rename-preview",
        params: { old: "fn", new: "other", define_in: "./src/lib.ts" },
        yes: true,
      },
      realRoot,
    );
    expect(result).toMatchObject({
      ok: false,
      status: 400,
      error: expect.stringContaining('"other" is already used at src/lib.ts:2'),
    });
    expect(readFileSync(join(realRoot, "src", "lib.ts"), "utf8")).toBe(source);
  });

  it("rejects yes without force when recipe is not auto_fixable", async () => {
    const result = await handleApply(
      {
        recipe: "migrate-deprecated",
        params: { symbol: "runQuery", replacement: "runQry" },
        yes: true,
      },
      projectRoot,
    );
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining("auto_fixable"),
    });
  });

  it("returns fixpoint envelope fields on until_empty dry_run", async () => {
    writeRenameMarkerRecipe(projectRoot);
    _resetRecipesCacheForTests();
    writeFileSync(
      join(projectRoot, "src", "marked.ts"),
      "// FIXME: todo item\nexport const MARKED = 1;\n",
      "utf8",
    );
    const db = openDb();
    try {
      insertFile(db, {
        path: "src/marked.ts",
        content_hash: "h-marked",
        size: 40,
        line_count: 2,
        language: "typescript",
        last_modified: 1,
        indexed_at: 1,
      });
      db.run(
        `INSERT INTO markers (file_path, line_number, kind, content)
         VALUES ('src/marked.ts', 1, 'FIXME', 'todo item')`,
      );
    } finally {
      closeDb(db);
    }
    const result = await handleApply(
      {
        recipe: "rename-marker",
        params: { from_kind: "FIXME", to_kind: "XXX" },
        dry_run: true,
        until_empty: true,
        max_passes: 2,
      },
      projectRoot,
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      const payload = result.payload as {
        passes?: number;
        terminated_by?: string;
      };
      expect(payload.passes).toBeGreaterThanOrEqual(1);
      expect(payload.terminated_by).toBeDefined();
    }
  });
});

describe("handleApplyRows", () => {
  it("refuses commit_message over a dirty ./-spelled row file", async () => {
    const realRoot = realpathSync(projectRoot);
    const source = "export function runQuery() {}\n";
    const changed = `${source}// user edit\n`;
    const path = join(realRoot, "src/query.ts");
    writeFileSync(path, source, "utf8");
    execSync("git init -q", {
      cwd: realRoot,
      env: gitSpawnEnv(),
      stdio: "ignore",
    });
    execSync("git config user.email test@codemap.test", {
      cwd: realRoot,
      env: gitSpawnEnv(),
      stdio: "ignore",
    });
    execSync("git config user.name Codemap Test", {
      cwd: realRoot,
      env: gitSpawnEnv(),
      stdio: "ignore",
    });
    execSync("git add -- src/query.ts", {
      cwd: realRoot,
      env: gitSpawnEnv(),
      stdio: "ignore",
    });
    execSync("git commit -qm initial", {
      cwd: realRoot,
      env: gitSpawnEnv(),
      stdio: "ignore",
    });
    writeFileSync(path, changed, "utf8");
    const db = openDb();
    try {
      db.run("UPDATE files SET content_hash = ? WHERE path = 'src/query.ts'", [
        hashContent(changed),
      ]);
    } finally {
      closeDb(db);
    }

    const result = await handleApply(
      {
        recipe: "rename-preview",
        params: { old: "runQuery", new: "runQry", kind: "function" },
        yes: true,
        commit_message: "rename runQuery",
      },
      realRoot,
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("src/query.ts");
      expect(result.error).toContain("commit_message");
      expect(result.status).toBe(400);
    }
    expect(readFileSync(path, "utf8")).toBe(changed);
  });

  it("refuses a stale explicit row even when the target line still matches", async () => {
    const source = "export function runQuery() {}\n";
    const changed = source + "// local edit\n";
    const path = join(projectRoot, "src/query.ts");
    writeFileSync(path, changed);
    const args = {
      yes: true,
      rows: [
        {
          file_path: "src/query.ts",
          line_start: 1,
          before_pattern: "runQuery",
          after_pattern: "runQry",
          if_hash: hashContent(source),
        },
      ],
    };
    expect(await handleApplyRows(args, projectRoot)).toMatchObject({
      ok: true,
      payload: {
        applied: false,
        conflicts: [
          { reason: "file content changed since rows were computed" },
        ],
      },
    });
    expect(readFileSync(path, "utf8")).toBe(changed);
    writeFileSync(path, source);
    expect(await handleApplyRows(args, projectRoot)).toMatchObject({
      ok: true,
      payload: { applied: true, conflicts: [] },
    });
  });

  it("rejects a write request without yes", async () => {
    const result = await handleApplyRows(
      {
        rows: [
          {
            file_path: "src/query.ts",
            line_start: 1,
            before_pattern: "runQuery",
            after_pattern: "runQry",
          },
        ],
      },
      projectRoot,
    );
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining("yes: true"),
    });
  });

  it("returns dry-run envelope for explicit rows", async () => {
    writeFileSync(
      join(projectRoot, "src", "query.ts"),
      "export function runQuery() {}\n",
      "utf8",
    );
    const result = await handleApplyRows(
      {
        rows: [
          {
            file_path: "src/query.ts",
            line_start: 1,
            before_pattern: "runQuery",
            after_pattern: "runQry",
          },
        ],
        dry_run: true,
      },
      projectRoot,
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.payload).toMatchObject({
        mode: "dry-run",
        applied: false,
      });
    }
  });

  it("writes disk when yes: true", async () => {
    writeFileSync(
      join(projectRoot, "src", "query.ts"),
      "export function runQuery() {}\n",
      "utf8",
    );
    const result = await handleApplyRows(
      {
        rows: [
          {
            file_path: "src/query.ts",
            line_start: 1,
            before_pattern: "runQuery",
            after_pattern: "runQry",
          },
        ],
        yes: true,
      },
      projectRoot,
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(readFileSync(join(projectRoot, "src", "query.ts"), "utf8")).toBe(
        "export function runQry() {}\n",
      );
    }
  });

  it("refuses an anchored row once its evidence no longer matches the index", async () => {
    const source = "export function runQuery() {}\n";
    const edited = `${source}// local edit\n`;
    const path = join(projectRoot, "src", "query.ts");
    writeFileSync(path, source);
    const row = {
      file_path: "src/query.ts",
      line_start: 1,
      before_pattern: "runQuery",
      after_pattern: "runQry",
    };
    const anchored = {
      ...row,
      signal_id: "sig_0123456789abcdef0123456789abcdef",
      evidence_hash: computeEvidenceHash({
        row,
        fileHashes: new Map([["src/query.ts", hashContent(source)]]),
      }),
    };

    // Against the index the surface was written from, the row is applicable.
    expect(
      await handleApplyRows({ rows: [anchored], dry_run: true }, projectRoot),
    ).toMatchObject({ ok: true, payload: { applied: false, conflicts: [] } });

    // Edit + reindex: disk and index agree again, the surface's hash does not.
    writeFileSync(path, edited);
    const db = openDb();
    try {
      db.run("UPDATE files SET content_hash = ? WHERE path = 'src/query.ts'", [
        hashContent(edited),
      ]);
    } finally {
      closeDb(db);
    }

    expect(
      await handleApplyRows({ rows: [anchored], yes: true }, projectRoot),
    ).toMatchObject({
      ok: true,
      payload: {
        mode: "apply",
        applied: false,
        files: [],
        conflicts: [
          {
            file_path: "src/query.ts",
            line_start: 1,
            reason: "evidence stale",
            signal_id: "sig_0123456789abcdef0123456789abcdef",
          },
        ],
        hint: expect.stringContaining("Re-run the recipe"),
      },
    });
    expect(readFileSync(path, "utf8")).toBe(edited);
  });

  it("keeps extra recipe columns (name) through the transport schema — an anchored row still applies", async () => {
    const source = "export function runQuery() {}\n";
    const path = join(projectRoot, "src", "query.ts");
    writeFileSync(path, source);
    const row = {
      file_path: "src/query.ts",
      line_start: 1,
      before_pattern: "runQuery",
      after_pattern: "runQry",
      name: "runQuery",
    };
    const anchored = {
      ...row,
      signal_id: "sig_0123456789abcdef0123456789abcdef",
      evidence_hash: computeEvidenceHash({
        row,
        fileHashes: new Map([["src/query.ts", hashContent(source)]]),
      }),
    };
    // Exactly what http-server.validate does before handleApplyRows.
    const parsed = z.object(applyRowsArgsSchema).parse({
      rows: [anchored],
      dry_run: true,
    });
    expect(await handleApplyRows(parsed, projectRoot)).toMatchObject({
      ok: true,
      payload: { applied: false, conflicts: [] },
    });
  });
});

describe("handleApply commit_message", () => {
  beforeEach(() => {
    execSync("git init", { cwd: projectRoot, stdio: "ignore" });
    execSync("git config user.email test@codemap.test", {
      cwd: projectRoot,
      stdio: "ignore",
    });
    execSync("git config user.name Codemap Test", {
      cwd: projectRoot,
      stdio: "ignore",
    });
    execSync("git add -A", { cwd: projectRoot, stdio: "ignore" });
    execSync('git commit -m "initial"', {
      cwd: projectRoot,
      stdio: "ignore",
    });
  });

  it("commits after recipe apply when commit_message is set", async () => {
    const realRoot = realpathSync(projectRoot);
    writeFileSync(
      join(realRoot, "src", "query.ts"),
      "export function runQuery() {}\n",
      "utf8",
    );
    const result = await handleApply(
      {
        recipe: "rename-preview",
        params: { old: "runQuery", new: "runQry", kind: "function" },
        yes: true,
        commit_message: "chore: rename via MCP handler",
      },
      realRoot,
    );
    expect(result.ok).toBe(true);
    const log = execSync("git log --oneline", {
      cwd: realRoot,
      env: gitSpawnEnv(),
      encoding: "utf8",
    });
    expect(log).toContain("chore: rename via MCP handler");
  });
});

describe("handleApplyDiffInput", () => {
  it("rejects a write request without yes", async () => {
    const result = await handleApplyDiffInput(
      {
        diff_text: `--- a/src/query.ts
+++ b/src/query.ts
@@ -1,1 +1,1 @@
-runQuery
+runQry
`,
      },
      projectRoot,
    );
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining("yes: true"),
    });
  });

  it("returns dry-run envelope for unified diff text", async () => {
    writeFileSync(
      join(projectRoot, "src", "query.ts"),
      "export function runQuery() {}\n",
      "utf8",
    );
    const result = await handleApplyDiffInput(
      {
        diff_text: `diff --git a/src/query.ts b/src/query.ts
--- a/src/query.ts
+++ b/src/query.ts
@@ -1,1 +1,1 @@
-export function runQuery() {}
+export function runQry() {}
`,
        dry_run: true,
      },
      projectRoot,
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.payload).toMatchObject({
        mode: "dry-run",
        applied: false,
      });
    }
  });
});

describe("handleContext", () => {
  it("returns the bootstrap envelope with start_here", async () => {
    const result = await handleContext({});
    expect(result.ok).toBe(true);
    if (result.ok) {
      const payload = result.payload as Record<string, unknown>;
      expect(payload.start_here).toBeDefined();
      expect(payload.codemap).toMatchObject({
        schema_version: expect.any(Number),
      });
    }
  });

  it("treats whitespace-only intent as no intent", async () => {
    const result = await handleContext({ intent: "   " });
    expect(result.ok).toBe(true);
    if (result.ok) {
      const payload = result.payload as {
        start_here?: { classified_as: string };
        intent?: unknown;
      };
      expect(payload.start_here?.classified_as).toBe("default");
      expect(payload.intent).toBeUndefined();
    }
  });

  it("omits start_here when compact even with include_snippets", async () => {
    const result = await handleContext({
      compact: true,
      include_snippets: true,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      const payload = result.payload as Record<string, unknown>;
      expect(payload.start_here).toBeUndefined();
      expect(payload.map_id).toBeUndefined();
      expect(payload.codebase_map).toBeUndefined();
    }
  });

  it("includes map_id and codebase_map by default", async () => {
    const result = await handleContext({});
    expect(result.ok).toBe(true);
    if (result.ok) {
      const payload = result.payload as {
        map_id?: string;
        codebase_map?: { cli_entry_hints: unknown[] };
      };
      expect(payload.map_id).toMatch(/^[0-9a-f]{16}$/);
      expect(payload.codebase_map?.cli_entry_hints.length).toBe(12);
    }
  });

  it("omits map fields when include_codebase_map is false", async () => {
    const result = await handleContext({ include_codebase_map: false });
    expect(result.ok).toBe(true);
    if (result.ok) {
      const payload = result.payload as Record<string, unknown>;
      expect(payload.start_here).toBeDefined();
      expect(payload.map_id).toBeUndefined();
      expect(payload.codebase_map).toBeUndefined();
    }
  });
});

it("returns an error when a recipe query outlasts the watcher wait", async () => {
  initCodemap(resolveCodemapConfig(projectRoot, { watchSyncTimeoutMs: 25 }));
  rmSync(getDatabasePath());
  const file = join(projectRoot, "src", "query.ts");
  writeFileSync(file, "/** @deprecated */\nexport const old = 1;");
  const query = () =>
    handleQueryRecipe({ recipe: "deprecated-symbols" }, projectRoot);
  expect(await withPreparedQuery(query)).toMatchObject({
    ok: true,
    payload: [{ name: "old" }],
    queryFreshness: { auto_indexed: { mode: "full", files: 1 } },
  });

  const { createReindexOnChange, runWatchLoop } = await import("./watcher");
  const batch = Promise.withResolvers<void>();
  const reindex = createReindexOnChange({ quiet: true });
  let queueEdit = () => {};
  const watcher = runWatchLoop({
    root: projectRoot,
    excludeDirNames: new Set(),
    debounceMs: 10_000,
    async onChange(paths) {
      await batch.promise;
      await reindex(paths);
    },
    backend: {
      start({ onEvent }) {
        queueEdit = () => onEvent("change", file);
      },
      async stop() {},
    },
  });
  try {
    writeFileSync(file, "export const updated = 2;");
    queueEdit();
    expect(await withPreparedQuery(query)).toMatchObject({
      ok: false,
      status: 500,
      error: expect.stringMatching(/25 ms.*Retry.*watcher/),
    });
  } finally {
    batch.resolve();
    await watcher.stop();
  }
  expect(await withPreparedQuery(query)).toMatchObject({
    ok: true,
    payload: [],
  });
});

describe("partial-index refusals", () => {
  /** Mark the index as covering `covered` only. */
  function markPartial(covered: string[]): void {
    const db = openDb();
    try {
      setMeta(db, META_COVERAGE_STATE, "partial");
      setMeta(db, META_COVERAGE_FILES, JSON.stringify(covered));
    } finally {
      closeDb(db);
    }
  }

  it("maps the prepared-query refusal to a 400, not a 500", async () => {
    // Auto-index off, so the prepared-query path refuses a partial index whose
    // coverage does not include this run's plan.
    writeFileSync(
      join(projectRoot, "src/other.ts"),
      "export const other = 1;\n",
    );
    markPartial(["src/query.ts"]);
    initCodemap(resolveCodemapConfig(projectRoot, { autoIndex: false }));
    const result = await withPreparedQuery(
      () => ({ ok: true, format: "json", payload: null }),
      affectedTestsScope({
        max_depth: 50,
        changed_files: "src/other.ts",
      }),
    );
    expect(result).toMatchObject({ ok: false, status: 400 });
    if (!result.ok) expect(result.error).toMatch(/partial/i);
  });

  it("maps a validate refusal on a partial index to a 400", async () => {
    markPartial(["src/query.ts"]);
    initCodemap(resolveCodemapConfig(projectRoot, { autoIndex: false }));
    expect(await handleValidate({ paths: ["src/query.ts"] })).toMatchObject({
      ok: false,
      status: 400,
    });
  });

  it("maps an impact refusal on a partial index to a 400", async () => {
    markPartial(["src/query.ts"]);
    initCodemap(resolveCodemapConfig(projectRoot, { autoIndex: false }));
    expect(await handleImpact({ target: "runQuery" })).toMatchObject({
      ok: false,
      status: 400,
    });
  });

  it("maps a show refusal on a partial index to a 400", async () => {
    markPartial(["src/query.ts"]);
    initCodemap(resolveCodemapConfig(projectRoot, { autoIndex: false }));
    const result = await handleShow({ name: "runQuery" }, projectRoot);
    expect(result).toMatchObject({ ok: false, status: 400 });
    if (!result.ok) expect(result.error).toMatch(/codemap --full/);
  });

  it("answers a whole-index read after upgrading the partial index when auto-index is on", async () => {
    markPartial(["src/query.ts"]);
    const result = await handleValidate({ paths: ["src/query.ts"] });
    expect(result.ok).toBe(true);
    const db = openDb();
    try {
      expect(readIndexCoverage(db).coverage).toBe("full");
    } finally {
      closeDb(db);
    }
  });
});
