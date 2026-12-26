import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { createCodemap } from "../api";
import { resolveCodemapConfig } from "../config";
import { closeDb, createTables, openDb, upsertQueryBaseline } from "../db";
import { hashContent } from "../hash";
import { configureResolver } from "../resolver";
import {
  getDatabasePath,
  getProjectRoot,
  getTsconfigPath,
  initCodemap,
  resetCodemapForTest,
} from "../runtime";
import {
  createOutsidePayload,
  linkOutside,
} from "../test-helpers/outside-payload";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";
import { canCreateSymlinks } from "../test/symlink-capable";
import { computeEvidenceHash } from "./decision-surface";
import { handleRequest } from "./http-server";
import { markFullCoverage } from "./index-coverage";
import * as indexInspection from "./index-inspection";
import { createMcpServer } from "./mcp-server";
import { MCP_TOOL_NAMES } from "./mcp-tool-allowlist";
import { MCP_TOOL_ANNOTATIONS } from "./mcp-tool-annotations";
import { _resetRecipesCacheForTests } from "./query-recipes";
import { createManagedWatchSession } from "./session-lifecycle";
import type { ManagedWatchSession } from "./session-lifecycle";
import { _resetWatchStateForTests, createPrimeIndex } from "./watcher";

installCodemapTestTeardown();

let benchDir: string;
let serverHandle: { close: () => Promise<void>; port: number } | undefined;

beforeEach(() => {
  benchDir = mkdtempSync(join(tmpdir(), "http-server-"));
  mkdirSync(join(benchDir, "src"), { recursive: true });
  writeFileSync(join(benchDir, "src", "a.ts"), "export const A = 1;\n");
  initCodemap(resolveCodemapConfig(benchDir, { autoIndex: false }));
  const db = openDb();
  try {
    createTables(db);
    markFullCoverage(db);
    db.run(
      "INSERT INTO files (path, content_hash, size, line_count, language, last_modified, indexed_at) VALUES ('src/a.ts', ?, 10, 1, 'typescript', 1, 1), ('src/b.ts', 'h2', 10, 1, 'typescript', 1, 1)",
      [hashContent("export const A = 1;\n")],
    );
    db.run(
      "INSERT INTO symbols (file_path, name, kind, line_start, line_end, signature, doc_comment) VALUES ('src/a.ts', 'foo', 'function', 1, 5, 'function foo()', NULL), ('src/a.ts', 'bar', 'const', 7, 7, 'const bar = 1', '/** @deprecated */')",
    );
  } finally {
    closeDb(db);
  }
});

afterEach(async () => {
  if (serverHandle !== undefined) {
    await serverHandle.close();
    serverHandle = undefined;
  }
  _resetWatchStateForTests();
  rmSync(benchDir, { recursive: true, force: true });
});

async function startServer(
  opts: {
    token?: string | undefined;
    managedWatchSession?: ManagedWatchSession;
    root?: string;
  } = {},
): Promise<{ port: number; close: () => Promise<void> }> {
  const serverRef: Server = createServer((req, res) => {
    void handleRequest(req, res, {
      version: "0.0.0-test",
      root: opts.root ?? benchDir,
      host: "127.0.0.1",
      port: 0,
      token: opts.token,
      managedWatchSession: opts.managedWatchSession,
    }).catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      res.statusCode = 500;
      res.end(JSON.stringify({ error: msg }));
    });
  });
  await new Promise<void>((resolve, reject) => {
    serverRef.once("error", reject);
    serverRef.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = serverRef.address();
  if (typeof addr !== "object" || addr === null) {
    throw new Error("expected AddressInfo");
  }
  return {
    port: addr.port,
    close: () =>
      new Promise<void>((resolve) => {
        serverRef.close(() => resolve());
      }),
  };
}

function subfolderProject(): { repo: string; project: string } {
  const repo = mkdtempSync(join(tmpdir(), "http-subfolder-"));
  const project = join(repo, "packages", "app");
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
  );
  const git = (...args: string[]) => {
    const r = spawnSync("git", args, { cwd: repo, env });
    if (r.status !== 0) throw new Error(r.stderr.toString());
  };
  const commit = (message: string) =>
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-q",
      "-m",
      message,
    );
  git("init", "-q", "-b", "main");
  mkdirSync(join(project, "src"), { recursive: true });
  writeFileSync(join(project, "src", "a.ts"), "export const A = 1;\n");
  git("add", "-A", "--", "packages");
  commit("base");
  writeFileSync(join(project, "src", "b.ts"), "export const B = 2;\n");
  git("add", "-A", "--", "packages");
  commit("head");
  resetCodemapForTest();
  initCodemap(resolveCodemapConfig(project, { autoIndex: false }));
  const db = openDb();
  try {
    createTables(db);
    markFullCoverage(db);
    db.run(
      "INSERT INTO files (path, content_hash, size, line_count, language, last_modified, indexed_at) VALUES ('src/a.ts', 'h1', 10, 1, 'typescript', 1, 1), ('src/b.ts', 'h2', 10, 1, 'typescript', 1, 1)",
    );
  } finally {
    closeDb(db);
  }
  return { repo, project };
}

async function postTool(
  port: number,
  name: string,
  body: unknown,
  opts: { token?: string } = {},
): Promise<{ status: number; json: any; headers: Headers }> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (opts.token !== undefined)
    headers["Authorization"] = `Bearer ${opts.token}`;
  const r = await fetch(`http://127.0.0.1:${port}/tool/${name}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  return {
    status: r.status,
    headers: r.headers,
    json: r.headers.get("content-type")?.includes("json")
      ? await r.json()
      : await r.text(),
  };
}

describe("http-server — health + tools catalog", () => {
  it("GET /health returns ok + version", async () => {
    serverHandle = await startServer();
    const r = await fetch(`http://127.0.0.1:${serverHandle.port}/health`);
    expect(r.status).toBe(200);
    expect(r.headers.get("X-Codemap-Version")).toBe("0.0.0-test");
    const body = (await r.json()) as { ok: boolean; version: string };
    expect(body.ok).toBe(true);
    expect(body.version).toBe("0.0.0-test");
  });

  it("GET /tools returns the catalog with annotation hints", async () => {
    serverHandle = await startServer();
    const r = await fetch(`http://127.0.0.1:${serverHandle.port}/tools`);
    const body = (await r.json()) as {
      tools: {
        name: string;
        readOnlyHint: boolean;
        destructiveHint: boolean;
        idempotentHint: boolean;
      }[];
    };
    expect(body.tools.map((t) => t.name)).toContain("query");
    expect(body.tools.map((t) => t.name)).toContain("audit");
    expect(body.tools.map((t) => t.name)).toContain("affected");
    expect(body.tools.map((t) => t.name)).toContain("trace");
    const query = body.tools.find((t) => t.name === "query");
    const apply = body.tools.find((t) => t.name === "apply");
    expect(query).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    });
    expect(apply).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
    });
    expect(body.tools).toHaveLength(MCP_TOOL_NAMES.length);
    for (const name of MCP_TOOL_NAMES) {
      const entry = body.tools.find((t) => t.name === name);
      expect(entry).toMatchObject(MCP_TOOL_ANNOTATIONS[name]);
    }
  });

  it("404 for unknown route", async () => {
    serverHandle = await startServer();
    const r = await fetch(`http://127.0.0.1:${serverHandle.port}/nope`);
    expect(r.status).toBe(404);
  });
});

describe("http-server — managed watch session", () => {
  it("starts one watcher on the first tool call, not on /health, and keeps it", async () => {
    let starts = 0;
    let stops = 0;
    const session = createManagedWatchSession({
      root: benchDir,
      excludeDirNames: new Set(["node_modules", ".git", "dist"]),
      recipesWatchPrefix: ".codemap/recipes/",
      debounceMs: 0,
      onChange: () => {},
      backend: {
        start() {
          starts++;
        },
        async stop() {
          stops++;
        },
      },
    });

    const serverRef: Server = createServer((req, res) => {
      void handleRequest(req, res, {
        version: "0.0.0-test",
        root: benchDir,
        host: "127.0.0.1",
        port: 0,
        token: undefined,
        managedWatchSession: session,
      }).catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        res.statusCode = 500;
        res.end(JSON.stringify({ error: msg }));
      });
    });
    await new Promise<void>((resolve, reject) => {
      serverRef.once("error", reject);
      serverRef.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = serverRef.address();
    if (typeof addr !== "object" || addr === null) {
      throw new Error("expected AddressInfo");
    }

    try {
      expect(session.isWatching()).toBe(false);
      const health = await fetch(`http://127.0.0.1:${addr.port}/health`);
      expect(health.status).toBe(200);
      expect(session.clientCount()).toBe(0);
      expect(session.isWatching()).toBe(false);
      expect(starts).toBe(0);

      const tool = await postTool(addr.port, "query", {
        sql: "SELECT COUNT(*) AS count FROM symbols",
      });
      expect(tool.status).toBe(200);
      const tools = await fetch(`http://127.0.0.1:${addr.port}/tools`);
      expect(tools.status).toBe(200);
      expect(session.clientCount()).toBe(1);
      expect(session.isWatching()).toBe(true);
      expect({ starts, stops }).toEqual({ starts: 1, stops: 0 });

      await session.forceStop();
      expect(stops).toBe(1);
    } finally {
      await new Promise<void>((resolve) => {
        serverRef.close(() => resolve());
      });
    }
  });
});

describe("http-server — while the watcher gets ready", () => {
  it("answers the first lookup from the watcher's first look, and checks for every later one", async () => {
    initCodemap(resolveCodemapConfig(benchDir, {}));
    configureResolver(benchDir, null);
    const inspect = spyOn(indexInspection, "inspectIndex");
    const session = createManagedWatchSession({
      root: benchDir,
      excludeDirNames: new Set(["node_modules", ".git", "dist"]),
      recipesWatchPrefix: ".codemap/recipes/",
      debounceMs: 0,
      onPrime: createPrimeIndex({ quiet: true }),
      onChange: () => {},
      backend: {
        start() {},
        whenReady: () => new Promise(() => {}),
        async stop() {},
      },
    });
    serverHandle = await startServer({ managedWatchSession: session });
    const { port } = serverHandle;
    const filesOf = async (name: string): Promise<string[]> => {
      const { json } = await postTool(port, "show", { name });
      return json.matches.map(
        (match: { file_path: string }) => match.file_path,
      );
    };
    const looksFor = async (name: string) => {
      const before = inspect.mock.calls.length;
      return {
        files: await filesOf(name),
        looks: inspect.mock.calls.length - before,
      };
    };

    try {
      writeFileSync(join(benchDir, "src", "a.ts"), "export const early = 1;\n");
      expect(await looksFor("early")).toEqual({
        files: ["src/a.ts"],
        looks: 1,
      });

      writeFileSync(
        join(benchDir, "src", "a.ts"),
        "export const later = 22;\n",
      );
      const later = await looksFor("later");
      expect(later.files).toEqual(["src/a.ts"]);
      expect(later.looks).toBeGreaterThan(0);
    } finally {
      inspect.mockRestore();
      await session.forceStop();
    }
  });
});

describe("http-server — unknown arguments", () => {
  it.each([...MCP_TOOL_NAMES])("%s refuses one", async (name) => {
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, name, { not_known: 1 });
    expect(r.status).toBe(400);
    expect(r.json.error).toContain('unknown argument "not_known"');
  });
});

describe("http-server — POST /tool/query", () => {
  it("rejects ATTACH without creating a file", async () => {
    serverHandle = await startServer();
    const target = join(benchDir, "attached.db");
    const r = await postTool(serverHandle.port, "query", {
      sql: `ATTACH DATABASE '${target}' AS extra`,
    });
    expect(r.status).toBe(400);
    expect(existsSync(target)).toBe(false);
  });
  it("returns row array for ad-hoc SQL", async () => {
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "query", {
      sql: "SELECT name, kind FROM symbols ORDER BY name",
    });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("application/json");
    expect(r.headers.get("X-Codemap-Pending-Sync")).toBe("false");
    expect(r.headers.get("X-Codemap-Commit-Drift")).toBe("false");
    expect(r.json).toEqual([
      { name: "bar", kind: "const" },
      { name: "foo", kind: "function" },
    ]);
  });

  it("returns 400 + {error} for bad SQL", async () => {
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "query", {
      sql: "SELECT * FROM nonexistent",
    });
    expect(r.status).toBe(400);
    expect(r.json.error).toContain("nonexistent");
  });

  it("returns 400 for invalid JSON body", async () => {
    serverHandle = await startServer();
    const r = await fetch(`http://127.0.0.1:${serverHandle.port}/tool/query`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "not valid json",
    });
    expect(r.status).toBe(400);
    const body = (await r.json()) as { error: string };
    expect(body.error).toContain("invalid JSON body");
  });

  it("format=sarif returns application/sarif+json", async () => {
    serverHandle = await startServer();
    const r = await fetch(`http://127.0.0.1:${serverHandle.port}/tool/query`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sql: "SELECT name, file_path, line_start FROM symbols WHERE name = 'bar'",
        format: "sarif",
      }),
    });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("application/sarif+json");
    const doc = (await r.json()) as { version: string };
    expect(doc.version).toBe("2.1.0");
  });

  it("format=codeclimate returns application/json", async () => {
    serverHandle = await startServer();
    const r = await fetch(`http://127.0.0.1:${serverHandle.port}/tool/query`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sql: "SELECT name, file_path, line_start FROM symbols WHERE name = 'bar'",
        format: "codeclimate",
      }),
    });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("application/json");
    const issues = (await r.json()) as unknown[];
    expect(Array.isArray(issues)).toBe(true);
    expect(issues.length).toBeGreaterThan(0);
  });

  it("format=badge markdown returns text/plain", async () => {
    serverHandle = await startServer();
    const r = await fetch(`http://127.0.0.1:${serverHandle.port}/tool/query`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sql: "SELECT name, file_path, line_start FROM symbols WHERE name = 'bar'",
        format: "badge",
      }),
    });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("text/plain");
    expect(await r.text()).toBe("codemap: 1 found");
  });

  it("format=badge badge_style=json returns application/json", async () => {
    serverHandle = await startServer();
    const r = await fetch(`http://127.0.0.1:${serverHandle.port}/tool/query`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sql: "SELECT name, file_path, line_start FROM symbols WHERE name = 'bar'",
        format: "badge",
        badge_style: "json",
      }),
    });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("application/json");
    expect(await r.json()).toMatchObject({
      schemaVersion: 1,
      message: "1 found",
      count: 1,
    });
  });

  it("format=annotations returns text/plain", async () => {
    serverHandle = await startServer();
    const r = await fetch(`http://127.0.0.1:${serverHandle.port}/tool/query`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sql: "SELECT name, file_path, line_start FROM symbols WHERE name = 'bar'",
        format: "annotations",
      }),
    });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("text/plain");
    const text = await r.text();
    expect(text).toMatch(/^::notice file=src\/a\.ts,line=7::bar/);
  });
});

describe("http-server — POST /tool/{other tools}", () => {
  it("query_batch returns N envelopes", async () => {
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "query_batch", {
      statements: [{ sql: "SELECT 1 AS n" }, { sql: "SELECT 2 AS n" }],
    });
    expect(r.status).toBe(200);
    expect(r.json).toEqual([[{ n: 1 }], [{ n: 2 }]]);
  });

  it("query_recipe routes to the recipe SQL", async () => {
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "query_recipe", {
      recipe: "deprecated-symbols",
    });
    expect(r.status).toBe(200);
    expect(Array.isArray(r.json)).toBe(true);
    expect(r.json[0]).toMatchObject({ name: "bar" });
  });

  it("query_recipe returns 404 for unknown recipe (not 400 — semantics matter)", async () => {
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "query_recipe", {
      recipe: "does-not-exist",
    });
    expect(r.status).toBe(404);
    expect(r.json.error).toContain("does-not-exist");
  });

  it("context returns the bootstrap envelope", async () => {
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "context", { compact: true });
    expect(r.status).toBe(200);
    expect(r.json.codemap.schema_version).toBeGreaterThan(0);
    expect(r.json.index_freshness.parse_error_files).toBe(0);
  });

  it("context returns start_here and include_snippets on full envelope", async () => {
    writeFileSync(
      join(benchDir, "src", "snippet.ts"),
      "export const SNIP = 1;\n",
    );
    const db = openDb();
    try {
      db.run(
        "INSERT INTO files (path, content_hash, size, line_count, language, last_modified, indexed_at) VALUES ('src/snippet.ts', 'hs', 10, 1, 'typescript', 1, 1)",
      );
      db.run(
        "INSERT INTO symbols (file_path, name, kind, line_start, line_end, signature, is_exported, is_default_export, members, doc_comment, value, parent_name, visibility, complexity, name_column_start, name_column_end, scope_local_id, body_line_count, param_count, nesting_depth, return_type, is_async, is_generator) VALUES ('src/snippet.ts', 'SNIP', 'const', 1, 1, 'export const SNIP = 1', 1, 0, NULL, NULL, NULL, NULL, NULL, NULL, 0, 0, 0, NULL, NULL, NULL, NULL, 0, 0)",
      );
      db.run(
        "INSERT INTO dependencies (from_path, to_path) VALUES ('src/b.ts', 'src/snippet.ts')",
      );
    } finally {
      closeDb(db);
    }

    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "context", {
      include_snippets: true,
    });
    expect(r.status).toBe(200);
    expect(r.json.start_here?.index_summary).toBeDefined();
    const leader = r.json.start_here?.hub_leaders?.find(
      (h: { file_path: string }) => h.file_path === "src/snippet.ts",
    );
    expect(leader?.signatures?.[0]?.snippet).toContain("export const SNIP");
  });

  it("context includes map_id and codebase_map by default", async () => {
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "context", {});
    expect(r.status).toBe(200);
    expect(r.json.map_id).toMatch(/^[0-9a-f]{16}$/);
    expect(r.json.codebase_map?.cli_entry_hints?.length).toBe(12);
  });

  it("context omits map fields when include_codebase_map is false", async () => {
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "context", {
      include_codebase_map: false,
    });
    expect(r.status).toBe(200);
    expect(r.json.start_here).toBeDefined();
    expect(r.json.map_id).toBeUndefined();
    expect(r.json.codebase_map).toBeUndefined();
  });

  it("validate returns staleness rows", async () => {
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "validate", {});
    expect(r.status).toBe(200);
    expect(Array.isArray(r.json)).toBe(true);
  });

  it("show returns matches envelope", async () => {
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "show", { name: "foo" });
    expect(r.status).toBe(200);
    expect(r.json.matches).toHaveLength(1);
    expect(r.json.matches[0].name).toBe("foo");
  });

  it("snippet returns matches with source/stale/missing fields", async () => {
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "snippet", { name: "foo" });
    expect(r.status).toBe(200);
    expect(r.json.matches[0]).toHaveProperty("stale");
    expect(r.json.matches[0]).toHaveProperty("missing");
  });

  it("show with query fast tier returns exact name matches", async () => {
    const db = openDb();
    try {
      db.run(
        `INSERT INTO symbols (file_path, name, kind, line_start, line_end, signature, doc_comment)
         VALUES ('src/a.ts', 'AuthService', 'class', 1, 1, 'class AuthService', NULL)`,
      );
    } finally {
      closeDb(db);
    }
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "show", {
      query: "name:AuthService",
    });
    expect(r.status).toBe(200);
    expect(r.json.matches).toHaveLength(1);
    expect(r.json.matches[0].name).toBe("AuthService");
  });

  it("show with query returns field-qualified substring matches", async () => {
    const db = openDb();
    try {
      db.run(
        `INSERT INTO symbols (file_path, name, kind, line_start, line_end, signature, doc_comment)
         VALUES ('src/a.ts', 'AuthService', 'class', 1, 1, 'class AuthService', NULL)`,
      );
    } finally {
      closeDb(db);
    }
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "show", {
      query: "kind:class name:Auth",
    });
    expect(r.status).toBe(200);
    expect(r.json.matches).toHaveLength(1);
    expect(r.json.matches[0].name).toBe("AuthService");
  });

  it("show with query returns empty matches when nothing matches", async () => {
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "show", {
      query: "name:DefinitelyNotIndexed",
    });
    expect(r.status).toBe(200);
    expect(r.json.matches).toEqual([]);
  });

  it("show with with_fts and empty source_fts returns warning", async () => {
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "show", {
      query: "secretToken",
      with_fts: true,
    });
    expect(r.status).toBe(200);
    expect(r.json.matches).toEqual([]);
    expect(r.json.warning).toContain("source_fts is empty");
  });

  it("snippet with query returns source for matches", async () => {
    const db = openDb();
    try {
      db.run(
        `INSERT INTO symbols (file_path, name, kind, line_start, line_end, signature, doc_comment)
         VALUES ('src/a.ts', 'AuthService', 'class', 1, 1, 'class AuthService', NULL)`,
      );
    } finally {
      closeDb(db);
    }
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "snippet", {
      query: "kind:class name:Auth",
    });
    expect(r.status).toBe(200);
    expect(r.json.matches).toHaveLength(1);
    expect(r.json.matches[0].name).toBe("AuthService");
    expect(r.json.matches[0].source).toBeDefined();
  });

  it("impact returns the {target, matches, summary} envelope", async () => {
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "impact", {
      target: "foo",
      direction: "down",
    });
    expect(r.status).toBe(200);
    expect(r.json.target).toMatchObject({ kind: "symbol", name: "foo" });
    expect(r.json.summary).toBeDefined();
    expect(Array.isArray(r.json.matches)).toBe(true);
  });

  it("affected returns transitive test paths for explicit paths", async () => {
    const db = openDb();
    try {
      db.run(
        `INSERT INTO files (path, content_hash, size, line_count, language, last_modified, indexed_at)
         VALUES ('src/lib/util.ts', 'h3', 10, 1, 'typescript', 1, 1),
                ('src/__tests__/util.test.ts', 'h4', 10, 1, 'typescript', 1, 1)`,
      );
      db.run(
        `INSERT INTO dependencies (from_path, to_path)
         VALUES ('src/__tests__/util.test.ts', 'src/lib/util.ts')`,
      );
      db.run(
        `INSERT INTO test_suites (file_path, name, kind, line_start, line_end, framework)
         VALUES ('src/__tests__/util.test.ts', 'util', 'describe', 1, 10, 'bun-test')`,
      );
    } finally {
      closeDb(db);
    }
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "affected", {
      paths: ["src/lib/util.ts"],
    });
    expect(r.status).toBe(200);
    expect(r.json).toEqual([
      {
        test_path: "src/__tests__/util.test.ts",
        impact_depth: 1,
      },
    ]);
  });

  it("affected on an unindexed repo answers from a scoped index", async () => {
    rmSync(getDatabasePath(), { force: true });
    initCodemap(resolveCodemapConfig(benchDir, { autoIndex: true }));
    configureResolver(getProjectRoot(), getTsconfigPath());
    writeFileSync(join(benchDir, "src", "lib.ts"), "export const lib = 1;\n");
    mkdirSync(join(benchDir, "src", "__tests__"), { recursive: true });
    writeFileSync(
      join(benchDir, "src", "__tests__", "lib.test.ts"),
      'import { lib } from "../lib";\nexpect(lib).toBe(1);\n',
    );
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "affected", {
      paths: ["src/lib.ts"],
    });
    expect(r.status).toBe(200);
    expect(r.json).toEqual([
      {
        test_path: "src/__tests__/lib.test.ts",
        impact_depth: 1,
      },
    ]);
    const summary = JSON.parse(
      r.headers.get("x-codemap-affected-summary") ?? "{}",
    );
    expect(summary.coverage.coverage).toBe("partial");
  }, 120_000);

  it("affected summary header carries an anchor count, not every anchor path", async () => {
    rmSync(getDatabasePath(), { force: true });
    initCodemap(resolveCodemapConfig(benchDir, { autoIndex: true }));
    configureResolver(getProjectRoot(), getTsconfigPath());
    writeFileSync(join(benchDir, "src", "lib.ts"), "export const lib = 1;\n");
    mkdirSync(join(benchDir, "src", "__tests__"), { recursive: true });
    writeFileSync(
      join(benchDir, "src", "__tests__", "lib.test.ts"),
      'import { lib } from "../lib";\nexpect(lib).toBe(1);\n',
    );
    const paths = [
      "src/lib.ts",
      ...Array.from(
        { length: 499 },
        (_, i) => `src/deeply/nested/dir/module-${i}-with-a-long-name.ts`,
      ),
    ];
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "affected", { paths });
    expect(r.status).toBe(200);
    const summary = JSON.parse(
      r.headers.get("x-codemap-affected-summary") ?? "{}",
    );
    expect(summary.coverage.coverage).toBe("partial");
    expect(summary.coverage.anchor_count).toBe(500);
    expect(summary.coverage.anchors).toBeUndefined();
    for (const [name, value] of r.headers.entries()) {
      expect(value.length, `header ${name}`).toBeLessThan(2048);
    }
  }, 180_000);

  it("affected selects a declared testReads test over HTTP", async () => {
    rmSync(getDatabasePath(), { force: true });
    initCodemap(
      resolveCodemapConfig(benchDir, {
        autoIndex: true,
        testReads: [
          { test: "test/source-scan.test.ts", globs: ["src/**"] },
          { test: "test/missing.test.ts", globs: ["nope/**"] },
        ],
      }),
    );
    configureResolver(getProjectRoot(), getTsconfigPath());
    writeFileSync(
      join(benchDir, "src", "price.ts"),
      "export const price = 1;\n",
    );
    mkdirSync(join(benchDir, "test"), { recursive: true });
    writeFileSync(
      join(benchDir, "test", "source-scan.test.ts"),
      'import { test, expect } from "bun:test";\nimport { readFileSync } from "node:fs";\ntest("no TODO", () => { expect(readFileSync("src/price.ts", "utf8")).not.toContain("TODO"); });\n',
    );
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "affected", {
      paths: ["src/price.ts"],
    });
    expect(r.status).toBe(200);
    expect(r.json).toEqual([
      {
        test_path: "test/source-scan.test.ts",
        impact_depth: 1,
      },
    ]);
    const summary = JSON.parse(
      r.headers.get("x-codemap-affected-summary") ?? "{}",
    );
    expect(summary.coverage.coverage).toBe("partial");
    expect(summary.warnings).toHaveLength(2);
    expect(summary.warnings[0]).toContain("test/missing.test.ts");
    expect(r.headers.get("x-codemap-warning") ?? "").toContain("testReads");
    expect(r.headers.get("x-codemap-warning") ?? "").toContain(
      "test/missing.test.ts",
    );
    expect(r.headers.get("x-codemap-graph-warning") ?? "").not.toContain(
      "testReads",
    );
  }, 180_000);

  it("affected headers stay small after many scoped calls accumulate anchors", async () => {
    rmSync(getDatabasePath(), { force: true });
    initCodemap(resolveCodemapConfig(benchDir, { autoIndex: true }));
    configureResolver(getProjectRoot(), getTsconfigPath());
    writeFileSync(join(benchDir, "src", "lib.ts"), "export const lib = 1;\n");
    mkdirSync(join(benchDir, "src", "__tests__"), { recursive: true });
    writeFileSync(
      join(benchDir, "src", "__tests__", "lib.test.ts"),
      'import { lib } from "../lib";\nexpect(lib).toBe(1);\n',
    );
    serverHandle = await startServer();
    for (let call = 0; call < 20; call++) {
      const paths = [
        "src/lib.ts",
        ...Array.from(
          { length: 49 },
          (_, i) => `src/accumulated/module-${call}-${i}-with-a-long-name.ts`,
        ),
      ];
      const r = await postTool(serverHandle.port, "affected", { paths });
      expect(r.status).toBe(200);
    }
    const r = await postTool(serverHandle.port, "affected", {
      paths: ["src/lib.ts"],
    });
    expect(r.status).toBe(200);
    for (const [name, value] of r.headers.entries()) {
      expect(value.length, `header ${name}`).toBeLessThan(2048);
    }
    const warning = r.headers.get("x-codemap-warning") ?? "";
    expect(warning).toMatch(/and \d+ more/);
  }, 300_000);

  it("affected with non-integer max_depth → 400 (Zod rejects)", async () => {
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "affected", {
      paths: ["src/a.ts"],
      max_depth: 1.5,
    });
    expect(r.status).toBe(400);
    expect(r.json.error).toContain('"affected"');
  });

  it("affected with paths: [] returns empty array", async () => {
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "affected", { paths: [] });
    expect(r.status).toBe(200);
    expect(r.json).toEqual([]);
  });

  it("affected git error uses changed_since label", async () => {
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "affected", {
      changed_since: "not-a-real-ref-xyz",
    });
    expect(r.status).toBe(400);
    expect(r.json.error).toContain("changed_since");
    expect(r.json.error).not.toContain("--changed-since");
  });

  function seedTraceGraph() {
    writeFileSync(
      join(benchDir, "src", "trace.ts"),
      "export function alpha() {\n  return beta();\n}\nexport function beta() {\n  return 1;\n}\n",
    );
    const db = openDb();
    try {
      db.run(
        `INSERT INTO files (path, content_hash, size, line_count, language, last_modified, indexed_at)
         VALUES ('src/trace.ts', 'ht', 100, 6, 'typescript', 1, 1)`,
      );
      db.run(
        `INSERT INTO symbols (name, kind, file_path, line_start, line_end, signature, is_exported, parent_name, visibility)
         VALUES ('alpha', 'function', 'src/trace.ts', 1, 3, 'alpha()', 1, NULL, 'export'),
                ('beta', 'function', 'src/trace.ts', 4, 6, 'beta()', 1, NULL, 'export')`,
      );
      db.run(
        `INSERT INTO calls (file_path, caller_name, caller_scope, callee_name, line_start, column_start, column_end)
         VALUES ('src/trace.ts', 'alpha', 'alpha', 'beta', 2, 0, 0)`,
      );
    } finally {
      closeDb(db);
    }
  }

  it("trace returns path and snippets", async () => {
    seedTraceGraph();
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "trace", {
      from: "alpha",
      to: "beta",
    });
    expect(r.status).toBe(200);
    expect(r.json.path).toHaveLength(1);
    expect(r.json.snippets.length).toBeGreaterThan(0);
    expect(r.json.truncated).toBe(false);
  });

  it("explore merges neighborhoods", async () => {
    seedTraceGraph();
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "explore", {
      names: ["alpha", "beta"],
    });
    expect(r.status).toBe(200);
    expect(r.json.names).toEqual(["alpha", "beta"]);
    expect(r.json.rows.length).toBeGreaterThan(0);
  });

  it("node returns center + neighborhood", async () => {
    seedTraceGraph();
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "node", {
      name: "alpha",
      include_snippets: true,
    });
    expect(r.status).toBe(200);
    expect(r.json.center.matches[0]?.name).toBe("alpha");
    expect(
      r.json.neighborhood.some((row: { name: string }) => row.name === "beta"),
    ).toBe(true);
  });

  it("trace with non-integer max_depth → 400 (Zod rejects)", async () => {
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "trace", {
      from: "a",
      to: "b",
      max_depth: 1.5,
    });
    expect(r.status).toBe(400);
    expect(r.json.error).toContain('"trace"');
  });

  it("explore with empty names → 400 (Zod rejects)", async () => {
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "explore", { names: [] });
    expect(r.status).toBe(400);
    expect(r.json.error).toContain('"explore"');
  });

  it("trace sets truncated when budget_chars is tiny", async () => {
    seedTraceGraph();
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "trace", {
      from: "alpha",
      to: "beta",
      budget_chars: 1,
    });
    expect(r.status).toBe(200);
    expect(r.json.truncated).toBe(true);
    expect(r.json.truncation?.snippets).toBe(true);
  });

  it("records recipe recency after trace", async () => {
    seedTraceGraph();
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "trace", {
      from: "alpha",
      to: "beta",
    });
    expect(r.status).toBe(200);
    const db = openDb();
    try {
      const row = db
        .query<{ run_count: number }>(
          "SELECT run_count FROM recipe_recency WHERE recipe_id = 'call-path'",
        )
        .get();
      expect(row?.run_count).toBeGreaterThanOrEqual(1);
    } finally {
      closeDb(db);
    }
  });

  it("list_baselines returns array (empty when none saved)", async () => {
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "list_baselines", {});
    expect(r.status).toBe(200);
    expect(Array.isArray(r.json)).toBe(true);
  });

  it("unknown tool returns 404 (not 501)", async () => {
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "bogus", {});
    expect(r.status).toBe(404);
    expect(r.json.error).toContain("unknown tool");
  });

  it("drop_baseline returns 404 for unknown name (not 400)", async () => {
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "drop_baseline", {
      name: "does-not-exist",
    });
    expect(r.status).toBe(404);
    expect(r.json.error).toContain("does-not-exist");
  });

  it("ingest_coverage returns 400 when path is missing", async () => {
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "ingest_coverage", {
      path: "no-such/coverage-final.json",
    });
    expect(r.status).toBe(400);
    expect(r.json.error).toContain("path not found");
  });

  it("query with missing baseline returns 404", async () => {
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "query", {
      sql: "SELECT 1",
      baseline: "does-not-exist",
    });
    expect(r.status).toBe(404);
    expect(r.json.error).toContain("does-not-exist");
  });

  it("query with baseline diff returns 200 envelope", async () => {
    const db = openDb();
    try {
      upsertQueryBaseline(db, {
        name: "snap-files",
        recipe_id: null,
        sql: "SELECT path FROM files ORDER BY path",
        rows_json: JSON.stringify([{ path: "src/a.ts" }]),
        row_count: 1,
        git_ref: null,
        created_at: 1,
      });
    } finally {
      closeDb(db);
    }
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "query", {
      sql: "SELECT path FROM files ORDER BY path",
      baseline: "snap-files",
    });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({
      added: [{ path: "src/b.ts" }],
      removed: [],
    });
  });

  it("query rejects baseline + group_by with 400", async () => {
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "query", {
      sql: "SELECT path FROM files",
      baseline: "snap",
      group_by: "directory",
    });
    expect(r.status).toBe(400);
    expect(r.json.error).toContain("group_by");
  });

  it("query with corrupt baseline rows_json returns 400", async () => {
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
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "query", {
      sql: "SELECT 1",
      baseline: "bad",
    });
    expect(r.status).toBe(400);
    expect(r.json.error).toContain("corrupt rows_json");
  });

  it("ingest_churn returns 400 when path is missing", async () => {
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "ingest_churn", {
      path: "no-such/churn.json",
    });
    expect(r.status).toBe(400);
    expect(r.json.error).toContain("churn file not found");
  });

  it("ingest_churn ingests churn JSON successfully", async () => {
    const churnDir = join(benchDir, "fixtures");
    mkdirSync(churnDir);
    writeFileSync(
      join(churnDir, "churn.json"),
      JSON.stringify([
        {
          file_path: "src/a.ts",
          commit_count: 5,
          weighted_commits: 4,
          lines_added: 10,
          lines_removed: 2,
          last_commit_at: "2026-06-01T00:00:00Z",
          churn_trend: "stable",
          computed_at: "2026-06-10T00:00:00Z",
        },
      ]),
    );
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "ingest_churn", {
      path: "fixtures/churn.json",
    });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({
      ingested: 1,
      preserved_unindexed: 0,
      shadowed: 0,
      dropped_paths: 0,
    });
    const db = openDb();
    try {
      expect(db.query("SELECT file_path FROM file_churn_ingest").all()).toEqual(
        [{ file_path: "src/a.ts" }],
      );
    } finally {
      closeDb(db);
    }
  });

  it("ingest_coverage ingests istanbul artifact successfully", async () => {
    const db = openDb();
    try {
      db.run(
        `INSERT INTO symbols (file_path, name, kind, line_start, line_end, signature, is_exported, is_default_export, body_line_count)
         VALUES ('src/a.ts', 'A', 'function', 1, 1, 'A()', 1, 0, 1)`,
      );
    } finally {
      closeDb(db);
    }
    const coverageDir = join(benchDir, "coverage");
    mkdirSync(coverageDir);
    writeFileSync(
      join(coverageDir, "coverage-final.json"),
      JSON.stringify({
        [`${benchDir}/src/a.ts`]: {
          path: `${benchDir}/src/a.ts`,
          statementMap: {
            "0": { start: { line: 1, column: 0 }, end: { line: 1, column: 1 } },
          },
          s: { "0": 1 },
        },
      }),
    );
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "ingest_coverage", {
      path: "coverage/coverage-final.json",
    });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({
      format: "istanbul",
      ingested: { symbols: 1 },
    });
  });

  it("query_recipe with missing baseline returns 404", async () => {
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "query_recipe", {
      recipe: "deprecated-symbols",
      baseline: "does-not-exist",
    });
    expect(r.status).toBe(404);
    expect(r.json.error).toContain("does-not-exist");
  });

  it("save_baseline explains why own SQL that writes is refused", async () => {
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "save_baseline", {
      name: "x",
      sql: "WITH x AS (SELECT 1) DELETE FROM files",
    });
    expect(r.json.error).toStartWith("Ad-hoc SQL is read-only");
  });

  it("gives the error of a broken project recipe and names its file once on stderr", async () => {
    const recipesDir = join(benchDir, ".codemap", "recipes");
    mkdirSync(recipesDir, { recursive: true });
    writeFileSync(join(recipesDir, "fan-out.sql"), "");
    _resetRecipesCacheForTests();
    const stderr = spyOn(console, "error").mockImplementation(() => {});
    try {
      serverHandle = await startServer();
      const { port } = serverHandle;
      for (let i = 0; i < 2; i++) {
        const r = await fetch(`http://127.0.0.1:${port}/resources`);
        const text = await r.text();
        expect(text).toContain("codemap://recipes/fan-in");
        expect(text).not.toContain("codemap://recipes/fan-out");
      }
      expect(stderr.mock.calls).toEqual([
        [expect.stringContaining(join(recipesDir, "fan-out.sql"))],
      ]);

      const resource = await fetch(
        `http://127.0.0.1:${port}/resources/${encodeURIComponent("codemap://recipes/fan-out")}`,
      );
      expect(((await resource.json()) as { error: string }).error).toContain(
        "is empty",
      );
      for (const [tool, args] of [
        ["query_recipe", { recipe: "fan-out" }],
        ["save_baseline", { name: "x", recipe: "fan-out" }],
        ["decision_surface", { recipe: "fan-out" }],
        ["apply", { recipe: "fan-out", dry_run: true }],
      ] as const) {
        const r = await postTool(port, tool, args);
        expect(r.status).not.toBe(200);
        expect(r.json.error).toContain("is empty");
      }
      const good = await postTool(port, "query_recipe", {
        recipe: "deprecated-symbols",
      });
      expect(good.status).toBe(200);
    } finally {
      stderr.mockRestore();
      _resetRecipesCacheForTests();
    }
  });

  it("save_baseline returns 404 for unknown recipe", async () => {
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "save_baseline", {
      name: "x",
      recipe: "does-not-exist",
    });
    expect(r.status).toBe(404);
  });
});

describe("http-server — IPv6 host bracketing", () => {
  it("does not throw for IPv6 host in opts (the URL parse path)", async () => {
    const { createServer } = await import("node:http");
    const { handleRequest } = await import("./http-server");
    const server = createServer((req, res) => {
      void handleRequest(req, res, {
        version: "0.0.0-test",
        root: benchDir,
        host: "::1",
        port: 7879,
        token: undefined,
      }).catch((err: unknown) => {
        res.statusCode = 500;
        res.end(String(err));
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    if (typeof addr !== "object" || addr === null) {
      throw new Error("expected AddressInfo");
    }
    const r = await fetch(`http://127.0.0.1:${addr.port}/health`);
    expect(r.status).toBe(200);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
});

describe("http-server — Zod input validation at HTTP boundary", () => {
  it("query without sql → 400 with structured error", async () => {
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "query", {});
    expect(r.status).toBe(400);
    expect(r.json.error).toContain("sql");
    expect(r.json.error).toContain('"query"');
  });

  it("query with sql=number → 400 with type-mismatch error", async () => {
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "query", { sql: 42 });
    expect(r.status).toBe(400);
    expect(r.json.error).toContain("sql");
  });

  it("show with name=number → 400 (not deep handler crash)", async () => {
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "show", { name: 1 });
    expect(r.status).toBe(400);
    expect(r.json.error).toContain("name");
  });

  it("query_recipe without recipe → 400", async () => {
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "query_recipe", {});
    expect(r.status).toBe(400);
    expect(r.json.error).toContain("recipe");
  });

  it("save_baseline without name → 400", async () => {
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "save_baseline", {
      sql: "SELECT 1",
    });
    expect(r.status).toBe(400);
    expect(r.json.error).toContain("name");
  });

  it("query_batch with empty statements → 400 (.min(1) fires)", async () => {
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "query_batch", {
      statements: [],
    });
    expect(r.status).toBe(400);
    expect(r.json.error).toContain("statements");
  });

  it("validation error message names the offending tool + path", async () => {
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "snippet", { name: 1 });
    expect(r.status).toBe(400);
    expect(r.json.error).toContain('"snippet"');
    expect(r.json.error).toContain("name");
  });

  it("audit rejects base + baseline_prefix combo (mutually exclusive)", async () => {
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "audit", {
      base: "origin/main",
      baseline_prefix: "v1",
      no_index: true,
    });
    expect(r.status).toBe(400);
    expect(r.json.error).toContain("mutually exclusive");
  });

  it("audit --base in non-git project errors cleanly", async () => {
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "audit", {
      base: "HEAD~1",
      no_index: true,
    });
    expect(r.status).toBe(400);
    expect(r.json.error).toContain("requires a git repository");
  });

  it("audit --base works when the project is a folder in a repository", async () => {
    const { repo, project } = subfolderProject();
    try {
      serverHandle = await startServer({ root: project });
      const r = await postTool(serverHandle.port, "audit", {
        base: "HEAD~1",
        no_index: true,
      });
      expect(r.json.error).toBeUndefined();
      expect(r.json.deltas.files.added).toEqual([
        { path: "src/b.ts", attribution: "introduced" },
      ]);
      expect(r.json.deltas.files.removed).toEqual([]);
    } finally {
      await serverHandle?.close();
      serverHandle = undefined;
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("impact without target → 400 with structured error", async () => {
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "impact", {});
    expect(r.status).toBe(400);
    expect(r.json.error).toContain('"impact"');
  });

  it("impact with non-integer depth → 400 (Zod rejects)", async () => {
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "impact", {
      target: "foo",
      depth: 1.5,
    });
    expect(r.status).toBe(400);
  });

  it("impact with unknown direction → 400 (Zod enum)", async () => {
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "impact", {
      target: "foo",
      direction: "sideways",
    });
    expect(r.status).toBe(400);
  });

  it("trace without from → 400 with structured error", async () => {
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "trace", { to: "bar" });
    expect(r.status).toBe(400);
    expect(r.json.error).toContain('"trace"');
    expect(r.json.error).toContain("from");
  });

  it("trace without to → 400 with structured error", async () => {
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "trace", { from: "foo" });
    expect(r.status).toBe(400);
    expect(r.json.error).toContain('"trace"');
    expect(r.json.error).toContain("to");
  });

  it("node with name=number → 400 (not deep handler crash)", async () => {
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "node", { name: 1 });
    expect(r.status).toBe(400);
    expect(r.json.error).toContain("name");
  });
});

function skillCliOutput(...args: string[]): string {
  const { stdout, exitCode } = Bun.spawnSync(
    [
      process.execPath,
      join(import.meta.dir, "../index.ts"),
      "--root",
      benchDir,
      "skill",
      ...args,
    ],
    { cwd: join(import.meta.dir, "../..") },
  );
  expect(exitCode).toBe(0);
  return stdout.toString();
}

describe("http-server — GET /resources", () => {
  it("GET /resources returns the catalog", async () => {
    serverHandle = await startServer();
    const r = await fetch(`http://127.0.0.1:${serverHandle.port}/resources`);
    expect(r.status).toBe(200);
    const body = (await r.json()) as { resources: { uri: string }[] };
    const uris = body.resources.map((x) => x.uri);
    expect(uris).toContain("codemap://recipes");
    expect(uris).toContain("codemap://schema");
    expect(uris).toContain("codemap://skill");
    expect(uris).toContain("codemap://skill/full");
    expect(uris).toContain("codemap://skill/overview");
    expect(uris).toContain("codemap://skill/query-patterns");
    expect(uris).toContain("codemap://rule");
  });

  it("GET /resources/{encoded uri} serves the skill index, a topic, and the full skill", async () => {
    serverHandle = await startServer();
    const getResource = (uri: string) =>
      fetch(
        `http://127.0.0.1:${serverHandle!.port}/resources/${encodeURIComponent(uri)}`,
      );

    const indexRes = await getResource("codemap://skill");
    expect(indexRes.status).toBe(200);
    expect(indexRes.headers.get("content-type")).toContain("text/markdown");
    const index = await indexRes.text();
    expect(index).toContain("codemap skill <topic>");
    expect(index).toContain("codemap skill --full");
    expect(index).toBe(skillCliOutput());

    const topicRes = await getResource("codemap://skill/query-patterns");
    expect(topicRes.status).toBe(200);
    const topic = await topicRes.text();
    expect(topic).toContain("## Query patterns");
    expect(topic).not.toContain("## Troubleshooting");

    const catalog = (await (
      await fetch(`http://127.0.0.1:${serverHandle.port}/resources`)
    ).json()) as { resources: { uri: string }[] };
    const topicUris = catalog.resources
      .map((r) => r.uri)
      .filter(
        (uri) =>
          uri.startsWith("codemap://skill/") && uri !== "codemap://skill/full",
      );
    expect(topicUris.length).toBeGreaterThanOrEqual(7);
    for (const uri of topicUris) {
      const res = await getResource(uri);
      expect(await res.text()).toBe(
        skillCliOutput(uri.slice("codemap://skill/".length)),
      );
    }

    const fullRes = await getResource("codemap://skill/full");
    expect(fullRes.status).toBe(200);
    const full = await fullRes.text();
    expect(full).toContain("## Query patterns");
    expect(full).toContain("## Troubleshooting");
    expect(full).toBe(skillCliOutput("--full"));

    const unknown = await getResource("codemap://skill/not-a-topic");
    expect(unknown.status).toBe(404);
  }, 30_000);

  it("GET /resources/{encoded uri} returns the recipes catalog", async () => {
    serverHandle = await startServer();
    const r = await fetch(
      `http://127.0.0.1:${serverHandle.port}/resources/${encodeURIComponent("codemap://recipes")}`,
    );
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("application/json");
    const body = (await r.json()) as { id: string }[];
    expect(Array.isArray(body)).toBe(true);
    const listed: unknown = body.find((recipe) => recipe.id === "fan-out");
    expect(listed).toEqual({
      id: "fan-out",
      description: expect.any(String),
      params: [
        { name: "row_limit", type: "number", required: false, default: 10 },
      ],
    });
  });

  it("GET /resources/{encoded uri} returns one recipe by id", async () => {
    serverHandle = await startServer();
    const r = await fetch(
      `http://127.0.0.1:${serverHandle.port}/resources/${encodeURIComponent("codemap://recipes/fan-out")}`,
    );
    expect(r.status).toBe(200);
    const body = (await r.json()) as { id: string };
    expect(body.id).toBe("fan-out");
  });

  it("GET /resources/{encoded uri} returns the schema DDL", async () => {
    serverHandle = await startServer();
    const r = await fetch(
      `http://127.0.0.1:${serverHandle.port}/resources/${encodeURIComponent("codemap://schema")}`,
    );
    expect(r.status).toBe(200);
    const body = (await r.json()) as { name: string; ddl: string }[];
    expect(body.find((t) => t.name === "files")).toBeDefined();
  });

  it("GET /resources/{encoded uri} 404s on unknown URI", async () => {
    serverHandle = await startServer();
    const r = await fetch(
      `http://127.0.0.1:${serverHandle.port}/resources/${encodeURIComponent("codemap://nope")}`,
    );
    expect(r.status).toBe(404);
  });

  it("GET /resources/{encoded uri} 404s on unknown recipe id", async () => {
    serverHandle = await startServer();
    const r = await fetch(
      `http://127.0.0.1:${serverHandle.port}/resources/${encodeURIComponent("codemap://recipes/does-not-exist")}`,
    );
    expect(r.status).toBe(404);
  });

  it("GET /resources/{encoded uri} 404s on a renamed recipe id and names the new one", async () => {
    serverHandle = await startServer();
    const r = await fetch(
      `http://127.0.0.1:${serverHandle.port}/resources/${encodeURIComponent("codemap://recipes/stale-imports")}`,
    );
    expect(r.status).toBe(404);
    expect(await r.json()).toEqual({
      error: '"stale-imports" is now called "unused-imports".',
    });
  });
});

describe("http-server — CSRF + DNS-rebinding guard", () => {
  it("rejects POST with Sec-Fetch-Site: cross-site (modern-browser CSRF)", async () => {
    serverHandle = await startServer();
    const r = await fetch(`http://127.0.0.1:${serverHandle.port}/tool/query`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Sec-Fetch-Site": "cross-site",
      },
      body: JSON.stringify({ sql: "SELECT 1" }),
    });
    expect(r.status).toBe(403);
    const body = (await r.json()) as { error: string };
    expect(body.error).toContain("Sec-Fetch-Site");
  });

  it("rejects POST with Sec-Fetch-Site: same-site (subdomain CSRF)", async () => {
    serverHandle = await startServer();
    const r = await fetch(
      `http://127.0.0.1:${serverHandle.port}/tool/save_baseline`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Sec-Fetch-Site": "same-site",
        },
        body: JSON.stringify({ name: "x", sql: "SELECT 1" }),
      },
    );
    expect(r.status).toBe(403);
  });

  it("allows Sec-Fetch-Site: none (direct user navigation)", async () => {
    serverHandle = await startServer();
    const r = await fetch(`http://127.0.0.1:${serverHandle.port}/health`, {
      headers: { "Sec-Fetch-Site": "none" },
    });
    expect(r.status).toBe(200);
  });

  it("allows Sec-Fetch-Site: same-origin (self-served page on same port)", async () => {
    serverHandle = await startServer();
    const r = await fetch(`http://127.0.0.1:${serverHandle.port}/health`, {
      headers: { "Sec-Fetch-Site": "same-origin" },
    });
    expect(r.status).toBe(200);
  });

  it("rejects Origin header (browser cross-origin POST)", async () => {
    serverHandle = await startServer();
    const r = await fetch(`http://127.0.0.1:${serverHandle.port}/tool/query`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://evil.com",
      },
      body: JSON.stringify({ sql: "SELECT 1" }),
    });
    expect(r.status).toBe(403);
    const body = (await r.json()) as { error: string };
    expect(body.error).toContain("Origin");
  });

  it("rejects Origin: null (opaque browser contexts)", async () => {
    serverHandle = await startServer();
    const r = await fetch(
      `http://127.0.0.1:${serverHandle.port}/tool/save_baseline`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "null" },
        body: JSON.stringify({ name: "csrf-test", sql: "SELECT 1" }),
      },
    );
    expect(r.status).toBe(403);
    const body = (await r.json()) as { error: string };
    expect(body.error).toContain("Origin: null");
  });

  it("rejects POST with mismatched Host header (DNS rebinding)", async () => {
    serverHandle = await startServer();
    const r = await fetch(`http://127.0.0.1:${serverHandle.port}/tool/query`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Host: "evil.com:9999",
      },
      body: JSON.stringify({ sql: "SELECT 1" }),
    });
    expect(r.status).toBe(403);
    const body = (await r.json()) as { error: string };
    expect(body.error).toContain("DNS rebinding");
  });

  it("CSRF guard runs before /health (auth-exempt liveness still gated)", async () => {
    serverHandle = await startServer();
    const r = await fetch(`http://127.0.0.1:${serverHandle.port}/health`, {
      headers: { "Sec-Fetch-Site": "cross-site" },
    });
    expect(r.status).toBe(403);
  });

  it("legitimate curl-style POST (no Origin / no Sec-Fetch-Site) passes", async () => {
    serverHandle = await startServer();
    const r = await fetch(`http://127.0.0.1:${serverHandle.port}/tool/query`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sql: "SELECT 1 AS n" }),
    });
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual([{ n: 1 }]);
  });

  it("allows localhost Host header on loopback bind", async () => {
    serverHandle = await startServer();
    const r = await fetch(`http://127.0.0.1:${serverHandle.port}/tool/query`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sql: "SELECT 1" }),
    });
    expect(r.status).toBe(200);
  });
});

describe("http-server — --token auth", () => {
  it("rejects POST without Authorization when token set (401)", async () => {
    serverHandle = await startServer({ token: "secret" });
    const r = await postTool(serverHandle.port, "query", {
      sql: "SELECT 1",
    });
    expect(r.status).toBe(401);
    expect(r.json.error).toContain("Bearer");
  });

  it("rejects POST with wrong Authorization (401)", async () => {
    serverHandle = await startServer({ token: "secret" });
    const r = await postTool(
      serverHandle.port,
      "query",
      { sql: "SELECT 1" },
      { token: "wrong" },
    );
    expect(r.status).toBe(401);
  });

  it("accepts POST with correct Bearer token", async () => {
    serverHandle = await startServer({ token: "secret" });
    const r = await postTool(
      serverHandle.port,
      "query",
      { sql: "SELECT 1 AS n" },
      { token: "secret" },
    );
    expect(r.status).toBe(200);
    expect(r.json).toEqual([{ n: 1 }]);
  });

  it("GET /health is auth-exempt even when token is set", async () => {
    serverHandle = await startServer({ token: "secret" });
    const r = await fetch(`http://127.0.0.1:${serverHandle.port}/health`);
    expect(r.status).toBe(200);
  });

  it("GET /tools requires the token (catalog leak protection)", async () => {
    serverHandle = await startServer({ token: "secret" });
    const r = await fetch(`http://127.0.0.1:${serverHandle.port}/tools`);
    expect(r.status).toBe(401);
  });
});

describe("http-server — apply tools", () => {
  it("refuses Git metadata and escaping symlinks over HTTP and MCP", async () => {
    const outside = mkdtempSync(join(tmpdir(), "codemap-http-apply-outside-"));
    const server = createMcpServer({
      version: "0.0.0-test",
      root: benchDir,
      env: {},
    });
    const client = new Client({ name: "apply-test", version: "0.0.0" });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    try {
      writeFileSync(join(outside, "outside.ts"), "export const A = 1;\n");
      symlinkSync(outside, join(benchDir, "linked"), "junction");
      writeFileSync(join(benchDir, ".git"), "gitdir: elsewhere\n");
      const args = {
        yes: true,
        rows: [
          {
            file_path: "src/a.ts",
            line_start: 1,
            before_pattern: "A",
            after_pattern: "B",
          },
          {
            file_path: "linked/outside.ts",
            line_start: 1,
            before_pattern: "A",
            after_pattern: "B",
          },
          {
            file_path: ".git",
            line_start: 1,
            before_pattern: "elsewhere",
            after_pattern: "another",
          },
        ],
      };
      const expected = {
        applied: false,
        conflicts: [
          {
            file_path: "linked/outside.ts",
            reason: "path escapes project root",
          },
          { file_path: ".git", reason: "path targets Git metadata" },
        ],
        summary: { rows_applied: 0 },
      };
      serverHandle = await startServer();
      await Promise.all([
        server.connect(serverTransport),
        client.connect(clientTransport),
      ]);
      const mcp = await client.callTool({
        name: "apply_rows",
        arguments: args,
      });
      expect(mcp.isError).not.toBe(true);
      if (!Array.isArray(mcp.content) || mcp.content[0]?.type !== "text")
        throw new Error("Expected MCP text content");
      const http = await postTool(serverHandle.port, "apply_rows", args);
      expect(http.status).toBe(200);
      expect(http.json).toMatchObject(expected);
      expect(JSON.parse(mcp.content[0].text)).toMatchObject(expected);
      expect(readFileSync(join(benchDir, "src/a.ts"), "utf8")).toBe(
        "export const A = 1;\n",
      );
      expect(readFileSync(join(benchDir, ".git"), "utf8")).toBe(
        "gitdir: elsewhere\n",
      );
      expect(readFileSync(join(outside, "outside.ts"), "utf8")).toBe(
        "export const A = 1;\n",
      );
    } finally {
      await client.close();
      await server.close();
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("checks explicit row hashes over HTTP and MCP even after the index refreshes", async () => {
    const source = "export const A = 1;\n";
    const changed = source + "// local edit\n";
    const path = join(benchDir, "src/a.ts");
    writeFileSync(path, changed);
    const db = openDb();
    try {
      db.run("UPDATE files SET content_hash = ? WHERE path = 'src/a.ts'", [
        hashContent(changed),
      ]);
    } finally {
      closeDb(db);
    }
    const args = {
      yes: true,
      rows: [
        {
          file_path: "src/a.ts",
          line_start: 1,
          before_pattern: "A",
          after_pattern: "B",
          if_hash: hashContent(source),
        },
      ],
    };
    const expected = {
      applied: false,
      conflicts: [
        {
          file_path: "src/a.ts",
          reason: "file content changed since rows were computed",
        },
      ],
    };
    serverHandle = await startServer();
    const server = createMcpServer({
      version: "0.0.0-test",
      root: benchDir,
      env: {},
    });
    const client = new Client({ name: "apply-hash-test", version: "0.0.0" });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([
        server.connect(serverTransport),
        client.connect(clientTransport),
      ]);
      const mcp = await client.callTool({
        name: "apply_rows",
        arguments: args,
      });
      expect(mcp.isError).not.toBe(true);
      if (!Array.isArray(mcp.content) || mcp.content[0]?.type !== "text")
        throw new Error("Expected MCP text content");
      expect(JSON.parse(mcp.content[0].text)).toMatchObject(expected);
      const http = await postTool(serverHandle.port, "apply_rows", args);
      expect(http.status).toBe(200);
      expect(http.json).toMatchObject(expected);
      expect(readFileSync(path, "utf8")).toBe(changed);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("refuses a diff if the indexed file changed outside the hunk", async () => {
    const changed = "export const A = 1;\n// local edit\n";
    const path = join(benchDir, "src/a.ts");
    writeFileSync(path, changed);
    serverHandle = await startServer();
    const result = await postTool(serverHandle.port, "apply_diff_input", {
      yes: true,
      diff_text:
        "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,2 +1,2 @@\n-export const A = 1;\n+export const B = 1;\n // local edit\n",
    });
    expect(result.status).toBe(200);
    expect(result.json).toMatchObject({
      applied: false,
      conflicts: [
        {
          file_path: "src/a.ts",
          reason: "file content changed since rows were computed",
        },
      ],
    });
    expect(readFileSync(path, "utf8")).toBe(changed);
  });

  function seedRenameApplyTarget(): void {
    writeFileSync(
      join(benchDir, "src", "rename-target.ts"),
      "export function runQuery() {}\n",
      "utf8",
    );
    const db = openDb();
    try {
      db.run(
        `INSERT INTO files (path, content_hash, size, line_count, language, last_modified, indexed_at)
         VALUES ('src/rename-target.ts', ?, 30, 1, 'typescript', 1, 1)`,
        [hashContent("export function runQuery() {}\n")],
      );
      db.run(
        `INSERT INTO symbols (file_path, name, kind, line_start, line_end, signature, is_exported, is_default_export, name_line, name_column_start)
         VALUES ('src/rename-target.ts', 'runQuery', 'function', 1, 1, 'runQuery()', 1, 0, 1, 16)`,
      );
    } finally {
      closeDb(db);
    }
  }

  it("POST /tool/apply dry_run returns native JSON envelope", async () => {
    seedRenameApplyTarget();
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "apply", {
      recipe: "rename-preview",
      params: { old: "runQuery", new: "runQry", kind: "function" },
      dry_run: true,
    });
    expect(r.status).toBe(200);
    expect(r.json.mode).toBe("dry-run");
    expect(r.json.applied).toBe(false);
  });

  it("POST /tool/apply_rows dry_run returns native JSON envelope", async () => {
    seedRenameApplyTarget();
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "apply_rows", {
      rows: [
        {
          file_path: "src/rename-target.ts",
          line_start: 1,
          before_pattern: "runQuery",
          after_pattern: "runQry",
        },
      ],
      dry_run: true,
    });
    expect(r.status).toBe(200);
    expect(r.json.mode).toBe("dry-run");
  });

  it("POST /tool/apply_rows keeps extra recipe columns — an anchored row applies", async () => {
    const source = "export const A = 1;\n";
    const path = join(benchDir, "src/a.ts");
    writeFileSync(path, source);
    const hash = hashContent(source);
    const db = openDb();
    try {
      db.run("UPDATE files SET content_hash = ? WHERE path = 'src/a.ts'", [
        hash,
      ]);
    } finally {
      closeDb(db);
    }
    const row = {
      file_path: "src/a.ts",
      line_start: 1,
      before_pattern: "A",
      after_pattern: "B",
      name: "A",
    };
    const anchored = {
      ...row,
      signal_id: "sig_0123456789abcdef0123456789abcdef",
      evidence_hash: computeEvidenceHash({
        row,
        fileHashes: new Map([["src/a.ts", hash]]),
      }),
    };
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "apply_rows", {
      rows: [anchored],
      dry_run: true,
    });
    expect(r.status).toBe(200);
    expect(r.json.conflicts).toEqual([]);
  });

  it("POST /tool/apply_diff_input dry_run parses diff text", async () => {
    seedRenameApplyTarget();
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "apply_diff_input", {
      diff_text: `--- a/src/rename-target.ts
+++ b/src/rename-target.ts
@@ -1,1 +1,1 @@
-export function runQuery() {}
+export function runQry() {}
`,
      dry_run: true,
    });
    expect(r.status).toBe(200);
    expect(r.json.summary.rows).toBeGreaterThanOrEqual(1);
  });

  it("POST /tool/apply without yes returns 400", async () => {
    seedRenameApplyTarget();
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "apply", {
      recipe: "rename-preview",
      params: { old: "runQuery", new: "runQry" },
    });
    expect(r.status).toBe(400);
    expect(r.json.error).toContain("yes: true");
  });

  it("POST /tool/apply yes:true writes disk", async () => {
    seedRenameApplyTarget();
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "apply", {
      recipe: "rename-preview",
      params: { old: "runQuery", new: "runQry", kind: "function" },
      yes: true,
    });
    expect(r.status).toBe(200);
    expect(r.json.applied).toBe(true);
    expect(
      readFileSync(join(benchDir, "src", "rename-target.ts"), "utf8"),
    ).toBe("export function runQry() {}\n");
  });
});

it("returns the same gate envelope over CLI, MCP, HTTP and API", async () => {
  const config = {
    gates: [
      {
        name: "no-files",
        sql: "SELECT path FROM files ORDER BY path",
        level: "error",
      },
    ],
  };
  writeFileSync(
    join(benchDir, ".codemap", "config.json"),
    JSON.stringify(config),
  );
  const api = await createCodemap({ root: benchDir });
  const cli = Bun.spawnSync([
    process.execPath,
    join(import.meta.dir, "..", "index.ts"),
    "--root",
    benchDir,
    "gate",
    "--json",
  ]);
  expect(cli.exitCode).toBe(1);
  const expected: unknown = JSON.parse(cli.stdout.toString());
  expect(expected).toMatchObject({ status: "fail" });

  serverHandle = await startServer();
  const http = await postTool(serverHandle.port, "gate", {});
  const server = createMcpServer({
    version: "0.0.0-test",
    root: benchDir,
    env: {},
  });
  const client = new Client({ name: "gate-test", version: "0.0.0" });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);
    const mcp = await client.callTool({ name: "gate", arguments: {} });
    expect(mcp.isError).not.toBe(true);
    if (!Array.isArray(mcp.content) || mcp.content[0]?.type !== "text")
      throw new Error("Expected MCP text content");
    expect(JSON.parse(mcp.content[0].text)).toEqual(expected);
    expect(http.status).toBe(200);
    expect(http.json).toEqual(expected);
    expect<unknown>(await api.gate()).toEqual(expected);

    for (const [format, contentType] of [
      ["sarif", "application/sarif+json"],
      ["annotations", "text/plain; charset=utf-8"],
      ["markdown", "text/plain; charset=utf-8"],
    ] as const) {
      const formatted = await postTool(serverHandle.port, "gate", { format });
      expect(formatted.status).toBe(200);
      expect(formatted.headers.get("content-type")).toBe(contentType);
      const apiText = await api.gate({ format });
      expect(formatted.json).toEqual(
        format === "sarif" ? JSON.parse(apiText) : apiText,
      );
      const mcpText = await client.callTool({
        name: "gate",
        arguments: { format },
      });
      expect(mcpText.content).toEqual([{ type: "text", text: apiText }]);
    }
  } finally {
    await client.close();
    await server.close();
  }
});

it("keeps query arrays stable across HTTP refreshes, opt-outs, and MCP refreshes", async () => {
  rmSync(getDatabasePath());
  await createCodemap({ root: benchDir });
  serverHandle = await startServer();
  const sql = "SELECT name FROM symbols";
  const http = await postTool(serverHandle.port, "query", { sql });
  expect(http.status).toBe(200);
  expect(http.json).toEqual([{ name: "A" }]);
  expect(http.headers.get("X-Codemap-Auto-Indexed")).toMatch(
    /^\{"mode":"full","files":1,"elapsed_ms":\d+\}$/,
  );

  writeFileSync(join(benchDir, "src", "a.ts"), "export const Updated = 1;");
  initCodemap(resolveCodemapConfig(benchDir, { autoIndex: false }));
  const optedOut = await postTool(serverHandle.port, "query", { sql });
  expect(optedOut.status).toBe(200);
  expect(optedOut.json).toEqual([{ name: "A" }]);
  expect(optedOut.headers.has("X-Codemap-Auto-Indexed")).toBe(false);

  initCodemap(resolveCodemapConfig(benchDir, { autoIndex: true }));
  const refreshed = await postTool(serverHandle.port, "query", { sql });
  expect(refreshed.status).toBe(200);
  expect(refreshed.json).toEqual([{ name: "Updated" }]);
  expect(refreshed.headers.get("X-Codemap-Auto-Indexed")).toMatch(
    /^\{"mode":"incremental","files":1,"elapsed_ms":\d+\}$/,
  );

  const fresh = await postTool(serverHandle.port, "query", { sql });
  expect(fresh.status).toBe(200);
  expect(fresh.json).toEqual(refreshed.json);
  expect(fresh.headers.has("X-Codemap-Auto-Indexed")).toBe(false);

  writeFileSync(join(benchDir, "src", "a.ts"), "export const Summarized = 1;");
  const summary = await postTool(serverHandle.port, "query", {
    sql,
    summary: true,
  });
  expect(summary.status).toBe(200);
  expect(summary.json).toMatchObject({
    count: 1,
    index_freshness: { auto_indexed: { mode: "incremental", files: 1 } },
  });

  writeFileSync(join(benchDir, "src", "a.ts"), "export const McpUpdated = 1;");
  const server = createMcpServer({ root: benchDir, version: "0.0.0-test" });
  const client = new Client({ name: "auto-index-test", version: "0.0.0" });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);
    const mcp = await client.callTool({ name: "query", arguments: { sql } });
    expect(mcp.isError).not.toBe(true);
    expect(mcp.content).toMatchObject([
      { type: "text", text: JSON.stringify([{ name: "McpUpdated" }]) },
      {
        type: "text",
        text: expect.stringContaining(
          '"auto_indexed":{"mode":"incremental","files":1',
        ),
      },
    ]);
  } finally {
    await client.close();
    await server.close();
  }
});

it("reports partial coverage for a symbol recipe over HTTP and MCP", async () => {
  rmSync(getDatabasePath());
  writeFileSync(join(benchDir, "src", "b.ts"), "export const B = 1;\n");
  await createCodemap({ root: benchDir });
  serverHandle = await startServer();
  const http = await postTool(serverHandle.port, "query_recipe", {
    recipe: "find-references",
    params: { name: "A" },
  });
  expect(http.json).toMatchObject([{ file_path: "src/a.ts" }]);
  expect(http.headers.get("X-Codemap-Warning")).toContain(
    "1 of 2 files indexed; scoped to A;",
  );

  const server = createMcpServer({ root: benchDir, version: "0.0.0-test" });
  const client = new Client({ name: "coverage-test", version: "0.0.0" });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);
    const mcp = await client.callTool({
      name: "query_recipe",
      arguments: { recipe: "find-references", params: { name: "B" } },
    });
    expect(mcp.content).toMatchObject([
      { type: "text", text: expect.stringContaining('"src/b.ts"') },
      {
        type: "text",
        text: expect.stringContaining(
          '"coverage":{"coverage":"partial","indexed_files":2,"include_set_files":2',
        ),
      },
      { type: "text", text: expect.stringContaining("@codemap/actions\n") },
    ]);
  } finally {
    await client.close();
    await server.close();
  }
});

it("builds the full index for a churn recipe after a scoped lookup", async () => {
  rmSync(getDatabasePath());
  writeFileSync(join(benchDir, "src", "b.ts"), "export const B = 1;\n");
  writeFileSync(
    join(benchDir, "churn.json"),
    JSON.stringify([
      { file_path: "src/b.ts", commit_count: 7, weighted_commits: 7 },
    ]),
  );
  await createCodemap({ root: benchDir });
  serverHandle = await startServer();
  const { port } = serverHandle;
  const lookup = await postTool(port, "query_recipe", {
    recipe: "find-references",
    params: { name: "A" },
  });
  expect(lookup.headers.get("X-Codemap-Auto-Indexed")).toContain(
    '"mode":"scoped","files":1',
  );
  const imported = await postTool(port, "ingest_churn", { path: "churn.json" });
  expect(imported.status).toBe(200);

  const sql = "SELECT file_path, commit_count FROM file_churn";
  initCodemap(resolveCodemapConfig(benchDir, { autoIndex: false }));
  const refused = await postTool(port, "query", { sql });
  expect(refused.status).toBe(400);
  expect(refused.json.error).toContain("codemap --full");

  initCodemap(resolveCodemapConfig(benchDir, { autoIndex: true }));
  const churn = await postTool(port, "query", { sql });
  expect(churn.json).toEqual([{ file_path: "src/b.ts", commit_count: 7 }]);
  expect(churn.headers.get("X-Codemap-Auto-Indexed")).toContain(
    '"mode":"full"',
  );
});

describe("http-server — ingest payload confinement (#397)", () => {
  it.skipIf(!canCreateSymlinks())(
    "ingest_churn refuses payload paths that escape the project root",
    async () => {
      const outside = createOutsidePayload(
        benchDir,
        "churn.json",
        "SECRET-CHURN-BYTES not json",
      );
      linkOutside(benchDir, "escalate-churn.json", outside.absPath);
      try {
        serverHandle = await startServer();
        for (const path of [
          outside.escapePath,
          outside.absPath,
          "escalate-churn.json",
        ]) {
          const r = await postTool(serverHandle.port, "ingest_churn", { path });
          expect(r.status).toBe(400);
          expect(r.json.error).toMatch(/project root/);
          expect(r.json.error).not.toMatch(/not valid JSON/);
          expect(r.json.error).not.toContain("SECRET-CHURN-BYTES");
        }
        const db = openDb();
        try {
          const rows =
            db
              .query<{ c: number }>("SELECT COUNT(*) AS c FROM file_churn")
              .get()?.c ?? 0;
          expect(rows).toBe(0);
        } finally {
          closeDb(db);
        }
      } finally {
        rmSync(outside.dir, { recursive: true, force: true });
      }
    },
  );

  it("ingest_churn parse errors never echo file content", async () => {
    writeFileSync(join(benchDir, "bad-churn.json"), "SECRET-CHURN-BYTES");
    serverHandle = await startServer();
    const r = await postTool(serverHandle.port, "ingest_churn", {
      path: "bad-churn.json",
    });
    expect(r.status).toBe(400);
    expect(r.json.error).toMatch(/not valid JSON/);
    expect(r.json.error).not.toContain("SECRET-CHURN-BYTES");
  });

  it.skipIf(!canCreateSymlinks())(
    "ingest_coverage refuses payload paths that escape the project root",
    async () => {
      const outside = createOutsidePayload(
        benchDir,
        "coverage-final.json",
        "SECRET-COVERAGE-BYTES not json",
      );
      linkOutside(benchDir, "escalate-coverage.json", outside.absPath);
      try {
        serverHandle = await startServer();
        for (const path of [
          outside.escapePath,
          outside.absPath,
          "escalate-coverage.json",
        ]) {
          const r = await postTool(serverHandle.port, "ingest_coverage", {
            path,
          });
          expect(r.status).toBe(400);
          expect(r.json.error).toMatch(/project root/);
          expect(r.json.error).not.toMatch(/not valid JSON/);
          expect(r.json.error).not.toContain("SECRET-COVERAGE-BYTES");
        }
        const runtime = await postTool(serverHandle.port, "ingest_coverage", {
          path: outside.dir,
          runtime: true,
        });
        expect(runtime.status).toBe(400);
        expect(runtime.json.error).toMatch(/project root/);
      } finally {
        rmSync(outside.dir, { recursive: true, force: true });
      }
    },
  );

  it("ingest_coverage parse errors never echo file content", async () => {
    writeFileSync(
      join(benchDir, "bad-coverage-final.json"),
      "SECRET-COVERAGE-BYTES",
    );
    const v8Dir = join(benchDir, "bad-v8");
    mkdirSync(v8Dir);
    writeFileSync(join(v8Dir, "coverage-1.json"), "SECRET-COVERAGE-BYTES");
    serverHandle = await startServer();
    for (const body of [
      { path: "bad-coverage-final.json" },
      { path: "bad-v8", runtime: true },
    ]) {
      const r = await postTool(serverHandle.port, "ingest_coverage", body);
      expect(r.status).toBe(400);
      expect(r.json.error).toMatch(/not valid JSON/);
      expect(r.json.error).not.toContain("SECRET-COVERAGE-BYTES");
    }
  });
});
