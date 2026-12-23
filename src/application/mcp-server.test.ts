import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { resolveCodemapConfig } from "../config";
import {
  closeDb,
  createTables,
  insertFile,
  openDb,
  upsertQueryBaseline,
} from "../db";
import { hashContent } from "../hash";
import { initCodemap } from "../runtime";
import {
  createOutsidePayload,
  linkOutside,
} from "../test-helpers/outside-payload";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";
import { canCreateSymlinks } from "../test/symlink-capable";
import { assembleMcpInstructions } from "./agent-content";
import { buildMcpInstructionsCodebaseMapAppendix } from "./context-engine";
import { computeEvidenceHash } from "./decision-surface";
import { markFullCoverage } from "./index-coverage";
import {
  createMcpServer,
  resolveMcpInitializeInstructions,
} from "./mcp-server";
import { MCP_TOOL_NAMES } from "./mcp-tool-allowlist";
import { MCP_TOOL_ANNOTATIONS } from "./mcp-tool-annotations";

installCodemapTestTeardown();

let benchDir: string;

beforeEach(() => {
  benchDir = mkdtempSync(join(tmpdir(), "mcp-server-"));
  mkdirSync(join(benchDir, "src"), { recursive: true });
  writeFileSync(join(benchDir, "src", "a.ts"), "export const A = 1;\n");
  initCodemap(resolveCodemapConfig(benchDir, { autoIndex: false }));
  const db = openDb();
  try {
    createTables(db);
    markFullCoverage(db);
    db.run(
      "INSERT INTO files (path, content_hash, size, line_count, language, last_modified, indexed_at) VALUES ('src/a.ts', 'h1', 10, 1, 'typescript', 1, 1), ('src/b.ts', 'h2', 10, 1, 'typescript', 1, 1), ('docs/c.md', 'h3', 5, 1, 'markdown', 1, 1)",
    );
  } finally {
    closeDb(db);
  }
});

afterEach(() => {
  rmSync(benchDir, { recursive: true, force: true });
});

async function makeClient(env?: NodeJS.ProcessEnv) {
  const server = createMcpServer({
    version: "0.0.0-test",
    root: benchDir,
    env,
  });
  const client = new Client({ name: "test-client", version: "0.0.0" });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
  return { client, server };
}

function readJson(result: unknown): any {
  const r = result as { content?: Array<{ type?: string; text?: string }> };
  const first = r.content?.[0];
  if (first?.type !== "text" || first.text === undefined) {
    throw new Error("expected text content");
  }
  return JSON.parse(first.text) as unknown;
}

describe("MCP server — initialize instructions", () => {
  it("includes tool-selection playbook in initialize handshake", async () => {
    const { client, server } = await makeClient();
    try {
      const instructions = client.getInstructions();
      expect(instructions).toBeDefined();
      expect(instructions!.length).toBeGreaterThan(500);
      expect(instructions).toContain("Session start");
      expect(instructions).toContain("codemap://rule");
      expect(instructions).toContain("codemap://skill");
      expect(instructions).toContain("topic index");
      expect(instructions).toContain("codemap://skill/full");
      expect(instructions).toContain("index_freshness");
      expect(instructions).toContain("start_here");
      expect(instructions).toContain("pending_sync");
    } finally {
      await server.close();
    }
  });

  it("resolveMcpInitializeInstructions honors caller-provided instructions", async () => {
    const custom = "custom-mcp-instructions\n";
    const resolved = await resolveMcpInitializeInstructions({
      instructions: custom,
    });
    expect(resolved).toBe(custom);
  });

  it("resolveMcpInitializeInstructions assembles codebase map appendix by default", async () => {
    const resolved = await resolveMcpInitializeInstructions({});
    expect(resolved).toContain("map_id:");
    expect(resolved).toContain("Session start");
  });

  it("can append codebase map block to initialize instructions", async () => {
    const db = openDb();
    let appendix: string;
    try {
      appendix = buildMcpInstructionsCodebaseMapAppendix(db, benchDir);
    } finally {
      closeDb(db, { readonly: true });
    }
    expect(appendix).toContain("map_id:");
    expect(appendix).toContain("Codebase map");

    const server = createMcpServer({
      version: "0.0.0-test",
      root: benchDir,
      instructions: assembleMcpInstructions(appendix),
    });
    const client = new Client({ name: "test-client", version: "0.0.0" });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([
        server.connect(serverTransport),
        client.connect(clientTransport),
      ]);
      const instructions = client.getInstructions();
      expect(instructions).toContain("map_id:");
      expect(instructions).toContain("call MCP tool `context`");
    } finally {
      await server.close();
    }
  });

  it("cites only shipped recipe ids", async () => {
    const { assembleMcpInstructions, extractMcpInstructionRecipeIds } =
      await import("./agent-content");
    const { listQueryRecipeCatalog } = await import("./query-recipes");
    const cited = extractMcpInstructionRecipeIds(assembleMcpInstructions());
    expect(cited.length).toBeGreaterThan(0);
    const catalog = new Set(listQueryRecipeCatalog().map((e) => e.id));
    for (const id of cited) {
      expect(catalog.has(id)).toBe(true);
    }
  });
});

describe("MCP server — tool allowlist", () => {
  it("registers only listed tools when CODEMAP_MCP_TOOLS is set", async () => {
    const { client, server } = await makeClient({
      CODEMAP_MCP_TOOLS: "query,show",
    });
    try {
      const tools = await client.listTools();
      const names = tools.tools.map((t) => t.name).sort();
      expect(names).toEqual(["query", "show"]);
    } finally {
      await server.close();
    }
  });

  it("excludes query_batch unless explicitly listed", async () => {
    const { client, server } = await makeClient({
      CODEMAP_MCP_TOOLS: "query",
    });
    try {
      const tools = await client.listTools();
      const names = tools.tools.map((t) => t.name);
      expect(names).toContain("query");
      expect(names).not.toContain("query_batch");
    } finally {
      await server.close();
    }
  });

  it("registers ToolAnnotations on every default tool", async () => {
    const { client, server } = await makeClient();
    try {
      const tools = await client.listTools();
      expect(tools.tools.map((t) => t.name).sort()).toEqual(
        [...MCP_TOOL_NAMES].sort(),
      );
      for (const tool of tools.tools) {
        expect(tool.annotations).toEqual(
          MCP_TOOL_ANNOTATIONS[tool.name as keyof typeof MCP_TOOL_ANNOTATIONS],
        );
      }
    } finally {
      await server.close();
    }
  });

  it("registers MCP ToolAnnotations on allowlisted tools", async () => {
    const { client, server } = await makeClient({
      CODEMAP_MCP_TOOLS: "query,apply,show",
    });
    try {
      const tools = await client.listTools();
      const byName = new Map(tools.tools.map((t) => [t.name, t]));
      expect(byName.get("query")?.annotations).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      });
      expect(byName.get("apply")?.annotations).toMatchObject({
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
      });
      expect(byName.get("show")?.annotations).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
      });
    } finally {
      await server.close();
    }
  });
});

describe("MCP server — query tool", () => {
  it("lists query and query_batch in tools/list", async () => {
    const { client, server } = await makeClient();
    try {
      const tools = await client.listTools();
      const names = tools.tools.map((t) => t.name).sort();
      expect(names).toContain("query");
      expect(names).toContain("query_batch");
    } finally {
      await server.close();
    }
  });

  it("query returns row array verbatim from CLI envelope shape", async () => {
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "query",
        arguments: { sql: "SELECT path FROM files ORDER BY path" },
      });
      expect(readJson(r)).toEqual([
        { path: "docs/c.md" },
        { path: "src/a.ts" },
        { path: "src/b.ts" },
      ]);
    } finally {
      await server.close();
    }
  });

  it("query honors summary flag", async () => {
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "query",
        arguments: { sql: "SELECT path FROM files", summary: true },
      });
      expect(readJson(r)).toMatchObject({
        count: 3,
        index_freshness: expect.objectContaining({
          parse_error_files: 0,
          pending_sync: expect.any(Boolean),
        }),
      });
    } finally {
      await server.close();
    }
  });

  it("query array payloads keep rows verbatim and attach freshness block", async () => {
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "query",
        arguments: { sql: "SELECT path FROM files ORDER BY path" },
      });
      const blocks =
        (r as { content?: Array<{ text?: string }> }).content ?? [];
      expect(blocks).toHaveLength(2);
      expect(JSON.parse(blocks[0]!.text!)).toEqual([
        { path: "docs/c.md" },
        { path: "src/a.ts" },
        { path: "src/b.ts" },
      ]);
      expect(blocks[1]!.text).toStartWith("@codemap/index_freshness\n");
    } finally {
      await server.close();
    }
  });

  it("query returns isError + {error} payload on bad SQL", async () => {
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "query",
        arguments: { sql: "SELECT * FROM nonexistent" },
      });
      expect((r as { isError?: boolean }).isError).toBe(true);
      expect(readJson(r)).toMatchObject({ error: expect.any(String) });
    } finally {
      await server.close();
    }
  });

  it("query format=sarif on ad-hoc SQL uses codemap.adhoc rule id", async () => {
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "query",
        arguments: {
          sql: "SELECT path AS file_path FROM files",
          format: "sarif",
        },
      });
      const doc = readJson(r);
      expect(doc.runs[0].tool.driver.rules[0].id).toBe("codemap.adhoc");
      expect(doc.runs[0].results.length).toBeGreaterThan(0);
    } finally {
      await server.close();
    }
  });
});

describe("MCP server — query_batch tool", () => {
  it("runs N statements with batch-wide flag defaults", async () => {
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "query_batch",
        arguments: {
          statements: [
            "SELECT path FROM files WHERE language='typescript' ORDER BY path",
            "SELECT path FROM files WHERE language='markdown'",
          ],
        },
      });
      const json = readJson(r);
      expect(json).toHaveLength(2);
      expect(json[0]).toEqual([{ path: "src/a.ts" }, { path: "src/b.ts" }]);
      expect(json[1]).toEqual([{ path: "docs/c.md" }]);
    } finally {
      await server.close();
    }
  });

  it("per-statement object overrides batch-wide flag", async () => {
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "query_batch",
        arguments: {
          statements: [
            "SELECT path FROM files",
            { sql: "SELECT path FROM files", summary: true },
          ],
        },
      });
      const json = readJson(r);
      expect(Array.isArray(json[0])).toBe(true);
      expect(json[1]).toEqual({ count: 3 });
    } finally {
      await server.close();
    }
  });

  it("string-form items inherit batch-wide summary default", async () => {
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "query_batch",
        arguments: {
          statements: ["SELECT path FROM files", "SELECT path FROM files"],
          summary: true,
        },
      });
      const json = readJson(r);
      expect(json).toEqual([{ count: 3 }, { count: 3 }]);
    } finally {
      await server.close();
    }
  });

  it("isolates changed_since failures per slot — siblings still succeed", async () => {
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "query_batch",
        arguments: {
          statements: [
            // ref that doesn't exist anywhere — git lookup should fail
            {
              sql: "SELECT path FROM files",
              changed_since: "definitely-not-a-real-ref-xyz123",
            },
            "SELECT path FROM files WHERE language='markdown'",
          ],
        },
      });
      const json = readJson(r);
      expect(json).toHaveLength(2);
      expect(json[0]).toMatchObject({ error: expect.any(String) });
      // Sibling statement still ran despite slot 0's git failure.
      expect(json[1]).toEqual([{ path: "docs/c.md" }]);
    } finally {
      await server.close();
    }
  });

  it("isolates per-statement errors — siblings still succeed", async () => {
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "query_batch",
        arguments: {
          statements: [
            "SELECT path FROM files WHERE language='markdown'",
            "SELECT * FROM nonexistent",
          ],
        },
      });
      const json = readJson(r);
      expect(json).toHaveLength(2);
      expect(json[0]).toEqual([{ path: "docs/c.md" }]);
      expect(json[1]).toMatchObject({ error: expect.any(String) });
    } finally {
      await server.close();
    }
  });
});

describe("MCP server — query_recipe tool", () => {
  it("lists query_recipe in tools/list", async () => {
    const { client, server } = await makeClient();
    try {
      const tools = await client.listTools();
      const names = tools.tools.map((t) => t.name);
      expect(names).toContain("query_recipe");
    } finally {
      await server.close();
    }
  });

  it("returns isError for unknown recipe id", async () => {
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "query_recipe",
        arguments: { recipe: "this-recipe-does-not-exist" },
      });
      expect((r as { isError?: boolean }).isError).toBe(true);
      expect(readJson(r)).toMatchObject({
        error: expect.stringContaining("this-recipe-does-not-exist"),
      });
    } finally {
      await server.close();
    }
  });

  it("sends the recipe actions once, in a block after the rows", async () => {
    // Seed a deprecated symbol so deprecated-symbols recipe returns it.
    const db = openDb();
    try {
      db.run(
        `INSERT INTO symbols (file_path, name, kind, line_start, line_end, signature, doc_comment)
         VALUES ('src/a.ts', 'oldFn', 'function', 1, 5, 'function oldFn()', '/** @deprecated use newFn */')`,
      );
    } finally {
      closeDb(db);
    }

    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "query_recipe",
        arguments: { recipe: "deprecated-symbols" },
      });
      const json = readJson(r);
      expect(Array.isArray(json)).toBe(true);
      expect(json.length).toBeGreaterThan(0);
      expect(json[0]).toMatchObject({
        name: "oldFn",
        file_path: "src/a.ts",
        kind: "function",
      });
      expect(json[0]).not.toHaveProperty("actions");
      const blocks = (r as { content: Array<{ text: string }> }).content
        .map((block) => block.text)
        .filter((text) => text.startsWith("@codemap/actions\n"));
      expect(blocks).toHaveLength(1);
      const actions = JSON.parse(
        blocks[0]!.slice("@codemap/actions\n".length),
      ) as Array<{ type: string }>;
      expect(actions.map((a) => a.type)).toEqual(
        expect.arrayContaining([
          "flag-caller",
          "apply-migrate-deprecated",
          "apply-deprecated-usages",
          "apply-add-jsdoc-deprecated",
        ]),
      );
    } finally {
      await server.close();
    }
  });

  it("composes summary flag with recipe", async () => {
    const { client, server } = await makeClient();
    try {
      // No deprecated symbols seeded for this test instance — should yield {count: 0}.
      const r = await client.callTool({
        name: "query_recipe",
        arguments: { recipe: "deprecated-symbols", summary: true },
      });
      expect(readJson(r)).toMatchObject({ count: 0 });
    } finally {
      await server.close();
    }
  });

  it("returns a SARIF doc with format=sarif", async () => {
    const db = openDb();
    try {
      db.run(
        `INSERT INTO symbols (file_path, name, kind, line_start, line_end, signature, doc_comment)
         VALUES ('src/a.ts', 'oldFn', 'function', 1, 5, 'function oldFn()', '/** @deprecated */')`,
      );
    } finally {
      closeDb(db);
    }
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "query_recipe",
        arguments: { recipe: "deprecated-symbols", format: "sarif" },
      });
      const doc = readJson(r);
      expect(doc.version).toBe("2.1.0");
      expect(doc.runs[0].tool.driver.rules[0].id).toBe(
        "codemap.deprecated-symbols",
      );
      expect(doc.runs[0].results).toHaveLength(1);
      expect(doc.runs[0].results[0].ruleId).toBe("codemap.deprecated-symbols");
    } finally {
      await server.close();
    }
  });

  it("returns annotation lines with format=annotations", async () => {
    const db = openDb();
    try {
      db.run(
        `INSERT INTO symbols (file_path, name, kind, line_start, line_end, signature, doc_comment)
         VALUES ('src/a.ts', 'oldFn', 'function', 7, 10, 'function oldFn()', '/** @deprecated */')`,
      );
    } finally {
      closeDb(db);
    }
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "query_recipe",
        arguments: { recipe: "deprecated-symbols", format: "annotations" },
      });
      const text = (r as { content: { text: string }[] }).content[0]!.text;
      expect(text).toMatch(/^::notice file=src\/a\.ts,line=7::oldFn/);
    } finally {
      await server.close();
    }
  });

  it("returns Code Climate JSON with format=codeclimate", async () => {
    const db = openDb();
    try {
      db.run(
        `INSERT INTO symbols (file_path, name, kind, line_start, line_end, signature, doc_comment)
         VALUES ('src/a.ts', 'oldFn', 'function', 1, 5, 'function oldFn()', '/** @deprecated */')`,
      );
    } finally {
      closeDb(db);
    }
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "query_recipe",
        arguments: { recipe: "deprecated-symbols", format: "codeclimate" },
      });
      const issues = readJson(r);
      expect(Array.isArray(issues)).toBe(true);
      expect(issues.length).toBeGreaterThan(0);
      expect(issues[0]).toMatchObject({
        check_name: "deprecated-symbols",
        severity: "minor",
        location: { path: "src/a.ts", lines: { begin: 1 } },
      });
    } finally {
      await server.close();
    }
  });

  it("returns badge markdown with format=badge", async () => {
    const db = openDb();
    try {
      db.run(
        `INSERT INTO symbols (file_path, name, kind, line_start, line_end, signature, doc_comment)
         VALUES ('src/a.ts', 'oldFn', 'function', 1, 5, 'function oldFn()', '/** @deprecated */')`,
      );
    } finally {
      closeDb(db);
    }
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "query_recipe",
        arguments: { recipe: "deprecated-symbols", format: "badge" },
      });
      const text = (r as { content: { text: string }[] }).content[0]!.text;
      expect(text).toBe("codemap: 1 issue");
    } finally {
      await server.close();
    }
  });

  it("returns codemap-badge/v1 with format=badge badge_style=json", async () => {
    const db = openDb();
    try {
      db.run(
        `INSERT INTO symbols (file_path, name, kind, line_start, line_end, signature, doc_comment)
         VALUES ('src/a.ts', 'oldFn', 'function', 1, 5, 'function oldFn()', '/** @deprecated */')`,
      );
    } finally {
      closeDb(db);
    }
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "query_recipe",
        arguments: {
          recipe: "deprecated-symbols",
          format: "badge",
          badge_style: "json",
        },
      });
      const doc = readJson(r);
      expect(doc).toMatchObject({
        schema: "codemap-badge/v1",
        count: 1,
        status: "fail",
      });
    } finally {
      await server.close();
    }
  });

  it("rejects format=codeclimate combined with summary", async () => {
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "query_recipe",
        arguments: {
          recipe: "deprecated-symbols",
          format: "codeclimate",
          summary: true,
        },
      });
      expect((r as { isError?: boolean }).isError).toBe(true);
      expect(readJson(r)).toMatchObject({
        error: expect.stringContaining("summary"),
      });
    } finally {
      await server.close();
    }
  });

  it("rejects badge_style without format=badge", async () => {
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "query",
        arguments: {
          sql: "SELECT 1",
          badge_style: "json",
        },
      });
      expect((r as { isError?: boolean }).isError).toBe(true);
      expect(readJson(r)).toMatchObject({
        error: expect.stringContaining("badge_style"),
      });
    } finally {
      await server.close();
    }
  });

  it("rejects format=sarif combined with summary", async () => {
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "query_recipe",
        arguments: {
          recipe: "deprecated-symbols",
          format: "sarif",
          summary: true,
        },
      });
      expect((r as { isError?: boolean }).isError).toBe(true);
      expect(readJson(r)).toMatchObject({
        error: expect.stringContaining("summary"),
      });
    } finally {
      await server.close();
    }
  });
});

describe("MCP server — audit / context / validate tools", () => {
  it("lists audit, context, validate in tools/list", async () => {
    const { client, server } = await makeClient();
    try {
      const tools = await client.listTools();
      const names = tools.tools.map((t) => t.name);
      expect(names).toContain("audit");
      expect(names).toContain("context");
      expect(names).toContain("validate");
    } finally {
      await server.close();
    }
  });

  it("audit skips its incremental-index prelude when watcher is active (Tracer 4)", async () => {
    // Driver: set the watcher-active flag manually so handleAudit treats
    // the index as fresh. With prelude skipped, audit must NOT throw the
    // 'no last_indexed_commit' error a prelude would have surfaced on a
    // freshly-created DB without git history. Confirms the skip.
    const { _markWatchActiveForTests, _resetWatchStateForTests } =
      await import("./watcher");
    let server: Awaited<ReturnType<typeof makeClient>>["server"] | undefined;
    try {
      // Mark + makeClient + everything else INSIDE the guard so a
      // throw doesn't leak the singleton flag into sibling tests
      // (caught by CodeRabbit on PR #47).
      _markWatchActiveForTests();
      const made = await makeClient();
      server = made.server;
      // Seed a baseline so audit has something to diff against.
      const db = openDb();
      try {
        upsertQueryBaseline(db, {
          name: "watch-skip-files",
          recipe_id: null,
          sql: "SELECT path FROM files",
          rows_json: "[]",
          row_count: 0,
          git_ref: null,
          created_at: 0,
        });
      } finally {
        closeDb(db);
      }
      const r = await made.client.callTool({
        name: "audit",
        arguments: { baseline_prefix: "watch-skip" },
      });
      // No isError — prelude was skipped, audit ran against the live DB.
      expect((r as { isError?: boolean }).isError).toBeUndefined();
      const json = readJson(r);
      expect(json.deltas).toBeDefined();
    } finally {
      if (server !== undefined) await server.close();
      _resetWatchStateForTests();
    }
  });

  it("audit returns isError when no baseline slot resolves", async () => {
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "audit",
        arguments: { baseline_prefix: "nonexistent", no_index: true },
      });
      expect((r as { isError?: boolean }).isError).toBe(true);
      expect(readJson(r)).toMatchObject({
        error: expect.stringContaining("baseline"),
      });
    } finally {
      await server.close();
    }
  });

  it("audit returns {head, deltas} envelope for a real baseline (no_index)", async () => {
    const db = openDb();
    try {
      upsertQueryBaseline(db, {
        name: "snap-files",
        recipe_id: null,
        sql: "SELECT path FROM files ORDER BY path",
        rows_json: JSON.stringify([
          { path: "docs/c.md" },
          { path: "src/a.ts" },
          { path: "src/b.ts" },
        ]),
        row_count: 3,
        git_ref: null,
        created_at: 1,
      });
    } finally {
      closeDb(db);
    }

    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "audit",
        arguments: { baseline_prefix: "snap", no_index: true },
      });
      const json = readJson(r) as {
        head: unknown;
        deltas: Record<string, { added: unknown[]; removed: unknown[] }>;
      };
      // No source change → no drift on files delta.
      const filesDelta = json.deltas.files;
      expect(filesDelta).toBeDefined();
      expect(filesDelta.added).toEqual([]);
      expect(filesDelta.removed).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it("audit rejects base + baseline_prefix as mutually exclusive", async () => {
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "audit",
        arguments: {
          base: "origin/main",
          baseline_prefix: "v1",
          no_index: true,
        },
      });
      expect((r as { isError?: boolean }).isError).toBe(true);
      const json = readJson(r);
      expect(json.error).toContain("mutually exclusive");
    } finally {
      await server.close();
    }
  });

  it("audit returns the {error: ...} envelope when --base used in non-git project", async () => {
    // benchDir is mkdtemp'd without `git init`, so isGitRepo() returns false.
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "audit",
        arguments: { base: "HEAD~1", no_index: true },
      });
      expect((r as { isError?: boolean }).isError).toBe(true);
      const json = readJson(r);
      expect(json.error).toContain("requires a git repository");
    } finally {
      await server.close();
    }
  });

  it("context returns the envelope shape (file count etc.)", async () => {
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "context",
        arguments: {},
      });
      const json = readJson(r);
      // The context envelope's exact shape lives in cmd-context.ts; smoke-check
      // a couple of fields that should always be present.
      expect(json).toMatchObject({
        codemap: { schema_version: expect.any(Number) },
        project: { root: expect.any(String), file_count: expect.any(Number) },
        start_here: expect.objectContaining({
          index_summary: expect.objectContaining({ files: expect.any(Number) }),
          recipes: expect.any(Array),
          hub_leaders: expect.any(Array),
        }),
        index_freshness: expect.objectContaining({
          parse_error_files: 0,
          pending_sync: expect.any(Boolean),
          commit_drift: expect.any(Boolean),
        }),
      });
    } finally {
      await server.close();
    }
  });

  it("context include_snippets adds snippet on hub leader signatures", async () => {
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
        "INSERT INTO dependencies (from_path, to_path) VALUES ('src/a.ts', 'src/snippet.ts')",
      );
    } finally {
      closeDb(db);
    }

    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "context",
        arguments: { include_snippets: true },
      });
      const json = readJson(r);
      const leader = json.start_here?.hub_leaders?.find(
        (h: { file_path: string }) => h.file_path === "src/snippet.ts",
      );
      expect(leader?.signatures?.[0]?.snippet).toContain("export const SNIP");
    } finally {
      await server.close();
    }
  });

  it("context compact omits start_here even with include_snippets", async () => {
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "context",
        arguments: { compact: true, include_snippets: true },
      });
      const json = readJson(r);
      expect(json.start_here).toBeUndefined();
    } finally {
      await server.close();
    }
  });

  it("context treats whitespace-only intent as no intent", async () => {
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "context",
        arguments: { intent: "   " },
      });
      const json = readJson(r);
      expect(json.start_here?.classified_as).toBe("default");
      expect(json.intent).toBeUndefined();
    } finally {
      await server.close();
    }
  });

  it("validate runs without error on the seeded files", async () => {
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "validate",
        arguments: { paths: [] },
      });
      const json = readJson(r);
      expect(Array.isArray(json)).toBe(true);
    } finally {
      await server.close();
    }
  });
});

describe("MCP server — baseline tools", () => {
  it("lists save_baseline / list_baselines / drop_baseline in tools/list", async () => {
    const { client, server } = await makeClient();
    try {
      const tools = await client.listTools();
      const names = tools.tools.map((t) => t.name);
      expect(names).toContain("save_baseline");
      expect(names).toContain("list_baselines");
      expect(names).toContain("drop_baseline");
    } finally {
      await server.close();
    }
  });

  it("save_baseline rejects passing both sql and recipe", async () => {
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "save_baseline",
        arguments: { name: "x", sql: "SELECT 1", recipe: "fan-out" },
      });
      expect((r as { isError?: boolean }).isError).toBe(true);
      expect(readJson(r)).toMatchObject({
        error: expect.stringContaining("exactly one"),
      });
    } finally {
      await server.close();
    }
  });

  it("save_baseline rejects passing neither sql nor recipe", async () => {
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "save_baseline",
        arguments: { name: "x" },
      });
      expect((r as { isError?: boolean }).isError).toBe(true);
      expect(readJson(r)).toMatchObject({
        error: expect.stringContaining("exactly one"),
      });
    } finally {
      await server.close();
    }
  });

  it("save_baseline saves SQL rows then list_baselines surfaces it", async () => {
    const { client, server } = await makeClient();
    try {
      const saved = await client.callTool({
        name: "save_baseline",
        arguments: {
          name: "snap-files",
          sql: "SELECT path FROM files ORDER BY path",
        },
      });
      expect(readJson(saved)).toMatchObject({
        saved: "snap-files",
        recipe_id: null,
        row_count: 3,
      });

      const listed = await client.callTool({
        name: "list_baselines",
        arguments: {},
      });
      const json = readJson(listed) as Array<{ name: string }>;
      expect(json.some((b) => b.name === "snap-files")).toBe(true);
    } finally {
      await server.close();
    }
  });

  it("save_baseline saves a recipe (recipe_id surfaces in payload)", async () => {
    const { client, server } = await makeClient();
    try {
      const saved = await client.callTool({
        name: "save_baseline",
        arguments: { name: "snap-deprecated", recipe: "deprecated-symbols" },
      });
      expect(readJson(saved)).toMatchObject({
        saved: "snap-deprecated",
        recipe_id: "deprecated-symbols",
      });
    } finally {
      await server.close();
    }
  });

  it("save_baseline returns isError for unknown recipe id", async () => {
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "save_baseline",
        arguments: { name: "x", recipe: "nope" },
      });
      expect((r as { isError?: boolean }).isError).toBe(true);
      expect(readJson(r)).toMatchObject({
        error: expect.stringContaining("nope"),
      });
    } finally {
      await server.close();
    }
  });

  it("drop_baseline removes the saved baseline; second drop returns isError", async () => {
    const { client, server } = await makeClient();
    try {
      await client.callTool({
        name: "save_baseline",
        arguments: { name: "to-drop", sql: "SELECT 1" },
      });

      const first = await client.callTool({
        name: "drop_baseline",
        arguments: { name: "to-drop" },
      });
      expect(readJson(first)).toMatchObject({ dropped: "to-drop" });

      const second = await client.callTool({
        name: "drop_baseline",
        arguments: { name: "to-drop" },
      });
      expect((second as { isError?: boolean }).isError).toBe(true);
      expect(readJson(second)).toMatchObject({
        error: expect.stringContaining("to-drop"),
      });
    } finally {
      await server.close();
    }
  });
});

describe("MCP server — ingest_coverage tool", () => {
  it("lists ingest_coverage in tools/list", async () => {
    const { client, server } = await makeClient();
    try {
      const tools = await client.listTools();
      const names = tools.tools.map((t) => t.name);
      expect(names).toContain("ingest_coverage");
    } finally {
      await server.close();
    }
  });

  it("ingests istanbul artifact and returns IngestResult envelope", async () => {
    const db = openDb();
    try {
      db.run(
        `INSERT INTO symbols (file_path, name, kind, line_start, line_end, signature, is_exported, is_default_export)
         VALUES ('src/a.ts', 'A', 'const', 1, 1, 'const A', 1, 0)`,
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

    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "ingest_coverage",
        arguments: { path: "coverage/coverage-final.json" },
      });
      expect((r as { isError?: boolean }).isError).toBeUndefined();
      expect(readJson(r)).toMatchObject({
        format: "istanbul",
        ingested: { symbols: 1 },
      });
    } finally {
      await server.close();
    }
  });

  it("returns isError when path is missing", async () => {
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "ingest_coverage",
        arguments: { path: "no-such/coverage-final.json" },
      });
      expect((r as { isError?: boolean }).isError).toBe(true);
      expect(readJson(r)).toMatchObject({
        error: expect.stringContaining("path not found"),
      });
    } finally {
      await server.close();
    }
  });
});

describe("MCP server — ingest_churn tool", () => {
  it("lists ingest_churn in tools/list", async () => {
    const { client, server } = await makeClient();
    try {
      const tools = await client.listTools();
      const names = tools.tools.map((t) => t.name);
      expect(names).toContain("ingest_churn");
    } finally {
      await server.close();
    }
  });

  it("ingests churn JSON and returns ingest envelope", async () => {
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

    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "ingest_churn",
        arguments: { path: "fixtures/churn.json" },
      });
      expect((r as { isError?: boolean }).isError).toBeUndefined();
      expect(readJson(r)).toMatchObject({
        ingested: 1,
        preserved_unindexed: 0,
        shadowed: 0,
        dropped_paths: 0,
      });
      // `manual: true` is what makes the row outlive a rebuild: it lands in the
      // preserved set, not only in `file_churn`.
      const db = openDb();
      try {
        expect(
          db.query("SELECT file_path FROM file_churn_ingest").all(),
        ).toEqual([{ file_path: "src/a.ts" }]);
      } finally {
        closeDb(db);
      }
    } finally {
      await server.close();
    }
  });

  it("returns isError when path is missing", async () => {
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "ingest_churn",
        arguments: { path: "no-such/churn.json" },
      });
      expect((r as { isError?: boolean }).isError).toBe(true);
      expect(readJson(r)).toMatchObject({
        error: expect.stringContaining("churn file not found"),
      });
    } finally {
      await server.close();
    }
  });
});

describe("MCP server — query baseline compare", () => {
  it("query with missing baseline returns isError", async () => {
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "query",
        arguments: { sql: "SELECT 1", baseline: "does-not-exist" },
      });
      expect((r as { isError?: boolean }).isError).toBe(true);
      expect(readJson(r)).toMatchObject({
        error: expect.stringContaining("does-not-exist"),
      });
    } finally {
      await server.close();
    }
  });

  it("query rejects baseline + group_by", async () => {
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "query",
        arguments: {
          sql: "SELECT path FROM files",
          baseline: "snap",
          group_by: "directory",
        },
      });
      expect((r as { isError?: boolean }).isError).toBe(true);
      expect(readJson(r)).toMatchObject({
        error: expect.stringContaining("group_by"),
      });
    } finally {
      await server.close();
    }
  });

  it("query_recipe baseline diff has the actions once, next to added", async () => {
    const db = openDb();
    try {
      upsertQueryBaseline(db, {
        name: "funcs",
        recipe_id: "deprecated-symbols",
        sql: "SELECT name FROM symbols WHERE doc_comment LIKE '%@deprecated%'",
        rows_json: JSON.stringify([]),
        row_count: 0,
        git_ref: null,
        created_at: 1,
      });
      db.run(
        `INSERT INTO symbols (file_path, name, kind, line_start, line_end, signature, doc_comment)
         VALUES ('src/a.ts', 'oldFn', 'function', 1, 5, 'function oldFn()', '/** @deprecated */')`,
      );
    } finally {
      closeDb(db);
    }

    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "query_recipe",
        arguments: { recipe: "deprecated-symbols", baseline: "funcs" },
      });
      const json = readJson(r) as {
        actions?: Array<{ type: string }>;
        added: Array<{ name: string }>;
      };
      expect(json.added).toHaveLength(1);
      expect(json.added[0]).toHaveProperty("name", "oldFn");
      expect(json.added[0]).not.toHaveProperty("actions");
      expect(json.actions?.map((a) => a.type)).toEqual(
        expect.arrayContaining(["flag-caller", "apply-migrate-deprecated"]),
      );
    } finally {
      await server.close();
    }
  });
});

function readResourceText(r: { contents: unknown[] }): string {
  const first = r.contents[0] as { text?: string };
  if (typeof first.text !== "string") {
    throw new Error("expected text resource content");
  }
  return first.text;
}

function runSkillCli(
  root: string,
  ...args: string[]
): {
  exitCode: number;
  out: string;
  err: string;
} {
  const { stdout, stderr, exitCode } = Bun.spawnSync(
    [
      process.execPath,
      join(import.meta.dir, "../index.ts"),
      "--root",
      root,
      ...args,
    ],
    { cwd: join(import.meta.dir, "../..") },
  );
  return { exitCode, out: stdout.toString(), err: stderr.toString() };
}

describe("MCP server — resources", () => {
  it("lists all static resources via resources/list (one as template)", async () => {
    const { client, server } = await makeClient();
    try {
      const list = await client.listResources();
      const uris = list.resources.map((r) => r.uri);
      // Static resources surface in resources/list directly.
      expect(uris).toContain("codemap://recipes");
      expect(uris).toContain("codemap://schema");
      expect(uris).toContain("codemap://skill");
      expect(uris).toContain("codemap://skill/full");
      expect(uris).toContain("codemap://skill/overview");
      expect(uris).toContain("codemap://skill/query-patterns");
      expect(uris).toContain("codemap://rule");
      expect(uris).toContain("codemap://mcp-instructions");
      // The recipe-by-id resource is a template — surfaced via list-template
      // callback as one entry per recipe id.
      const recipeUris = uris.filter((u) => u.startsWith("codemap://recipes/"));
      expect(recipeUris.length).toBeGreaterThan(0);

      const templates = await client.listResourceTemplates();
      const templateUris = templates.resourceTemplates.map(
        (t) => t.uriTemplate,
      );
      expect(templateUris).toContain("codemap://files/{+path}");
      expect(templateUris).toContain("codemap://symbols/{name}{?in}");
      expect(templateUris).toContain("codemap://symbols/{name}");
    } finally {
      await server.close();
    }
  });

  it("codemap://recipes returns the catalog as JSON", async () => {
    const { client, server } = await makeClient();
    try {
      const r = await client.readResource({ uri: "codemap://recipes" });
      expect(r.contents).toHaveLength(1);
      const first = r.contents[0] as { mimeType?: string };
      expect(first.mimeType).toBe("application/json");
      const parsed = JSON.parse(readResourceText(r));
      expect(Array.isArray(parsed)).toBe(true);
      expect(parsed.length).toBeGreaterThan(0);
      expect(parsed[0]).toMatchObject({
        id: expect.any(String),
        description: expect.any(String),
        category: expect.any(String),
        example: expect.stringContaining("codemap query --recipe"),
        sql: expect.any(String),
      });
    } finally {
      await server.close();
    }
  });

  it("codemap://recipes/{id} resolves a single recipe", async () => {
    const { client, server } = await makeClient();
    try {
      const r = await client.readResource({
        uri: "codemap://recipes/deprecated-symbols",
      });
      const parsed = JSON.parse(readResourceText(r));
      expect(parsed).toMatchObject({
        id: "deprecated-symbols",
        description: expect.any(String),
        sql: expect.stringContaining("@deprecated"),
        actions: expect.any(Array),
      });
    } finally {
      await server.close();
    }
  });

  it("codemap://schema returns DDL for live tables", async () => {
    const { client, server } = await makeClient();
    try {
      const r = await client.readResource({ uri: "codemap://schema" });
      const parsed = JSON.parse(readResourceText(r));
      expect(Array.isArray(parsed)).toBe(true);
      const filesEntry = parsed.find(
        (t: { name: string }) => t.name === "files",
      );
      expect(filesEntry).toBeDefined();
      expect(filesEntry.ddl).toContain("content_hash");
    } finally {
      await server.close();
    }
  });

  it("codemap://skill returns the topic index and codemap://skill/full returns the full skill", async () => {
    const { client, server } = await makeClient();
    try {
      const indexRes = await client.readResource({ uri: "codemap://skill" });
      const indexFirst = indexRes.contents[0] as { mimeType?: string };
      expect(indexFirst.mimeType).toBe("text/markdown");
      const index = readResourceText(indexRes);
      expect(index).toContain("codemap skill <topic>");
      expect(index).toContain("codemap skill --full");
      expect(index).toBe(runSkillCli(benchDir, "skill").out);

      const fullRes = await client.readResource({
        uri: "codemap://skill/full",
      });
      const full = readResourceText(fullRes);
      expect(full.startsWith("---")).toBe(true);
      expect(full).toContain("## Troubleshooting");
      expect(full).toBe(runSkillCli(benchDir, "skill", "--full").out);
    } finally {
      await server.close();
    }
  });

  it("serves one MCP resource per skill topic with the same text as the CLI", async () => {
    const { client, server } = await makeClient();
    try {
      const list = await client.listResources();
      const topicUris = list.resources
        .map((r) => r.uri)
        .filter(
          (uri) =>
            uri.startsWith("codemap://skill/") &&
            uri !== "codemap://skill/full",
        );
      expect(topicUris).toContain("codemap://skill/overview");
      expect(topicUris).toContain("codemap://skill/query-patterns");
      expect(topicUris.length).toBeGreaterThanOrEqual(7);
      for (const uri of topicUris) {
        const topic = uri.slice("codemap://skill/".length);
        const r = await client.readResource({ uri });
        const cli = runSkillCli(benchDir, "skill", topic);
        expect(cli.exitCode).toBe(0);
        expect(readResourceText(r)).toBe(cli.out);
      }
    } finally {
      await server.close();
    }
  }, 30_000);

  it("codemap://rule returns the bundled rule markdown", async () => {
    const { client, server } = await makeClient();
    try {
      const r = await client.readResource({ uri: "codemap://rule" });
      const first = r.contents[0] as { mimeType?: string };
      expect(first.mimeType).toBe("text/markdown");
      const text = readResourceText(r);
      expect(text.startsWith("---")).toBe(true);
      expect(text).toContain("alwaysApply: true");
    } finally {
      await server.close();
    }
  });

  it("codemap://mcp-instructions returns the MCP playbook", async () => {
    const { client, server } = await makeClient();
    try {
      const r = await client.readResource({
        uri: "codemap://mcp-instructions",
      });
      const first = r.contents[0] as { mimeType?: string };
      expect(first.mimeType).toBe("text/markdown");
      const text = readResourceText(r);
      expect(text).toContain("tool selection");
      expect(text).toContain("Session start");
    } finally {
      await server.close();
    }
  });

  it("codemap://files/{path} returns a per-file roll-up", async () => {
    const { client, server } = await makeClient();
    try {
      const r = await client.readResource({ uri: "codemap://files/src/a.ts" });
      const parsed = JSON.parse(readResourceText(r));
      expect(parsed).toMatchObject({
        path: "src/a.ts",
        language: "typescript",
        line_count: 1,
      });
      expect(Array.isArray(parsed.symbols)).toBe(true);
    } finally {
      await server.close();
    }
  });

  it("codemap://symbols/{name} plain address answers without ?in", async () => {
    const db = openDb();
    try {
      db.run(
        `INSERT INTO symbols (file_path, name, kind, line_start, line_end, signature, is_exported, is_default_export)
         VALUES ('src/a.ts', 'create', 'function', 1, 1, 'create', 1, 0),
                ('src/b.ts', 'create', 'function', 1, 1, 'create', 1, 0)`,
      );
    } finally {
      closeDb(db);
    }
    const { client, server } = await makeClient();
    try {
      const r = await client.readResource({ uri: "codemap://symbols/create" });
      const parsed = JSON.parse(readResourceText(r));
      expect(
        (parsed.matches as Array<{ file_path: string }>).map(
          (m) => m.file_path,
        ),
      ).toEqual(["src/a.ts", "src/b.ts"]);
    } finally {
      await server.close();
    }
  });

  it("codemap://symbols/{name} keeps a raw + in ?in and decodes encoded forms", async () => {
    const db = openDb();
    try {
      db.run(
        `INSERT INTO files (path, content_hash, size, line_count, language, last_modified, indexed_at)
         VALUES ('src/routes/+page.ts', 'hp', 10, 1, 'typescript', 1, 1),
                ('src/other.ts', 'ho', 10, 1, 'typescript', 1, 1)`,
      );
      db.run(
        `INSERT INTO symbols (file_path, name, kind, line_start, line_end, signature, is_exported, is_default_export)
         VALUES ('src/routes/+page.ts', 'load', 'function', 1, 1, 'load', 1, 0),
                ('src/other.ts', 'load', 'function', 1, 1, 'load', 1, 0)`,
      );
    } finally {
      closeDb(db);
    }
    const { client, server } = await makeClient();
    try {
      for (const uri of [
        "codemap://symbols/load?in=src/routes/+page.ts",
        "codemap://symbols/load?in=src%2Froutes%2F%2Bpage.ts",
      ]) {
        const r = await client.readResource({ uri });
        const parsed = JSON.parse(readResourceText(r));
        expect(
          (parsed.matches as Array<{ file_path: string }>).map(
            (m) => m.file_path,
          ),
          uri,
        ).toEqual(["src/routes/+page.ts"]);
      }
      const all = await client.readResource({
        uri: "codemap://symbols/load?in=",
      });
      expect(JSON.parse(readResourceText(all)).matches).toHaveLength(2);
    } finally {
      await server.close();
    }
  });

  it("codemap://symbols/{name} reads names with /, #, %, $ and unknown names", async () => {
    const db = openDb();
    try {
      db.run(
        `INSERT INTO symbols (file_path, name, kind, line_start, line_end, signature, is_exported, is_default_export)
         VALUES ('src/a.ts', 'a/b', 'const', 1, 1, 'x', 1, 0),
                ('src/a.ts', '#hash', 'const', 2, 2, 'x', 1, 0),
                ('src/a.ts', '100%', 'const', 3, 3, 'x', 1, 0),
                ('src/a.ts', '$dollar', 'const', 4, 4, 'x', 1, 0)`,
      );
    } finally {
      closeDb(db);
    }
    const { client, server } = await makeClient();
    try {
      const cases: Array<[string, string]> = [
        ["codemap://symbols/a%2Fb?in=src/a.ts", "a/b"],
        ["codemap://symbols/%23hash?in=src/a.ts", "#hash"],
        ["codemap://symbols/#hash?in=src/a.ts", "#hash"],
        ["codemap://symbols/100%25?in=src/a.ts", "100%"],
        ["codemap://symbols/100%?in=src/a.ts", "100%"],
        ["codemap://symbols/%24dollar?in=src/a.ts", "$dollar"],
        ["codemap://symbols/$dollar?in=src/a.ts", "$dollar"],
      ];
      for (const [uri, name] of cases) {
        const r = await client.readResource({ uri });
        const parsed = JSON.parse(readResourceText(r));
        expect(parsed.matches, uri).toHaveLength(1);
        expect(parsed.matches[0].name, uri).toBe(name);
      }
      const unknown = await client.readResource({
        uri: "codemap://symbols/nope",
      });
      const parsedUnknown = JSON.parse(readResourceText(unknown));
      expect(parsedUnknown.matches).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it("codemap://symbols/{name} resolves indexed symbols", async () => {
    const db = openDb();
    try {
      db.run(
        `INSERT INTO symbols (file_path, name, kind, line_start, line_end, signature, is_exported, is_default_export)
         VALUES ('src/a.ts', 'A', 'const', 1, 1, 'const A', 1, 0),
                ('src/b.ts', 'A', 'const', 1, 1, 'const A', 1, 0)`,
      );
    } finally {
      closeDb(db);
    }
    const { client, server } = await makeClient();
    try {
      const r = await client.readResource({
        uri: "codemap://symbols/A?in=src/a.ts",
      });
      const parsed = JSON.parse(readResourceText(r));
      expect(parsed.matches).toEqual([
        expect.objectContaining({
          name: "A",
          file_path: "src/a.ts",
        }),
      ]);
    } finally {
      await server.close();
    }
  });
});

describe("MCP server — show + snippet tools", () => {
  function seedSymbol(opts: {
    file: string;
    name: string;
    kind?: string;
    lineStart?: number;
    lineEnd?: number;
  }) {
    const db = openDb();
    try {
      db.run(
        `INSERT INTO symbols (file_path, name, kind, line_start, line_end, signature, is_exported, is_default_export)
         VALUES (?, ?, ?, ?, ?, ?, 1, 0)`,
        [
          opts.file,
          opts.name,
          opts.kind ?? "function",
          opts.lineStart ?? 1,
          opts.lineEnd ?? 1,
          `${opts.kind ?? "function"} ${opts.name}(): void`,
        ],
      );
    } finally {
      closeDb(db);
    }
  }

  it("lists show + snippet in tools/list", async () => {
    const { client, server } = await makeClient();
    try {
      const tools = await client.listTools();
      const names = tools.tools.map((t) => t.name);
      expect(names).toContain("show");
      expect(names).toContain("snippet");
    } finally {
      await server.close();
    }
  });

  it("show returns {matches} envelope for single match", async () => {
    seedSymbol({ file: "src/a.ts", name: "myFn", lineStart: 5, lineEnd: 10 });
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "show",
        arguments: { name: "myFn" },
      });
      const json = readJson(r);
      expect(json.matches).toHaveLength(1);
      expect(json.matches[0]).toMatchObject({
        name: "myFn",
        file_path: "src/a.ts",
        line_start: 5,
        line_end: 10,
      });
      expect(json.disambiguation).toBeUndefined();
    } finally {
      await server.close();
    }
  });

  it("show adds disambiguation block for multi-match", async () => {
    seedSymbol({ file: "src/a.ts", name: "shared", kind: "function" });
    seedSymbol({ file: "src/b.ts", name: "shared", kind: "const" });
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "show",
        arguments: { name: "shared" },
      });
      const json = readJson(r);
      expect(json.matches).toHaveLength(2);
      expect(json.disambiguation).toMatchObject({
        n: 2,
        by_kind: { function: 1, const: 1 },
        files: ["src/a.ts", "src/b.ts"],
      });
    } finally {
      await server.close();
    }
  });

  it("show with `in` filter narrows to one file", async () => {
    seedSymbol({ file: "src/a.ts", name: "shared" });
    seedSymbol({ file: "src/b.ts", name: "shared" });
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "show",
        arguments: { name: "shared", in: "src/a.ts" },
      });
      const json = readJson(r);
      expect(json.matches).toHaveLength(1);
      expect(json.matches[0].file_path).toBe("src/a.ts");
    } finally {
      await server.close();
    }
  });

  it("show returns empty matches when name unknown", async () => {
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "show",
        arguments: { name: "definitely-not-a-real-symbol-xyz" },
      });
      const json = readJson(r);
      expect(json.matches).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it("show with query fast tier returns exact name matches", async () => {
    seedSymbol({ file: "src/a.ts", name: "AuthService", kind: "class" });
    seedSymbol({ file: "src/b.ts", name: "Other", kind: "class" });
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "show",
        arguments: { query: "name:AuthService" },
      });
      const json = readJson(r);
      expect(json.matches).toHaveLength(1);
      expect(json.matches[0].name).toBe("AuthService");
    } finally {
      await server.close();
    }
  });

  it("show with query field search returns substring matches", async () => {
    seedSymbol({ file: "src/a.ts", name: "AuthService", kind: "class" });
    seedSymbol({ file: "src/b.ts", name: "Other", kind: "class" });
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "show",
        arguments: { query: "kind:class name:Auth" },
      });
      const json = readJson(r);
      expect(json.matches).toHaveLength(1);
      expect(json.matches[0].name).toBe("AuthService");
    } finally {
      await server.close();
    }
  });

  it("snippet with query field search returns source for matches", async () => {
    seedSymbol({
      file: "src/a.ts",
      name: "AuthService",
      kind: "class",
      lineStart: 1,
      lineEnd: 1,
    });
    seedSymbol({ file: "src/b.ts", name: "Other", kind: "class" });
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "snippet",
        arguments: { query: "kind:class name:Auth" },
      });
      const json = readJson(r);
      expect(json.matches).toHaveLength(1);
      expect(json.matches[0].name).toBe("AuthService");
      expect(json.matches[0].source).toBeDefined();
    } finally {
      await server.close();
    }
  });

  it("show with query returns empty matches when nothing matches", async () => {
    seedSymbol({ file: "src/a.ts", name: "AuthService", kind: "class" });
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "show",
        arguments: { query: "name:DefinitelyNotIndexed" },
      });
      expect(r.isError).not.toBe(true);
      const json = readJson(r);
      expect(json).toMatchObject({ matches: [] });
    } finally {
      await server.close();
    }
  });

  it("show with with_fts and empty source_fts returns warning", async () => {
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "show",
        arguments: { query: "secretToken", with_fts: true },
      });
      expect(r.isError).not.toBe(true);
      const json = readJson(r);
      expect(json.matches).toEqual([]);
      expect(json.warning).toContain("source_fts is empty");
    } finally {
      await server.close();
    }
  });

  it("snippet with with_fts and empty source_fts returns warning", async () => {
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "snippet",
        arguments: { query: "secretToken", with_fts: true },
      });
      expect(r.isError).not.toBe(true);
      const json = readJson(r);
      expect(json.matches).toEqual([]);
      expect(json.warning).toContain("source_fts is empty");
    } finally {
      await server.close();
    }
  });

  it("show errors when name and query are both passed", async () => {
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "show",
        arguments: { name: "foo", query: "name:foo" },
      });
      expect(r.isError).toBe(true);
    } finally {
      await server.close();
    }
  });

  it("show errors when kind and query are both passed", async () => {
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "show",
        arguments: { query: "name:foo", kind: "function" },
      });
      expect(r.isError).toBe(true);
    } finally {
      await server.close();
    }
  });

  it("show errors on unknown query field", async () => {
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "show",
        arguments: { query: "bogus:x" },
      });
      expect(r.isError).toBe(true);
    } finally {
      await server.close();
    }
  });

  it("snippet returns source text from disk + stale: false on fresh file", async () => {
    // Write a real file matching the seeded `files` row in the bench setup
    // (src/a.ts already exists with hash 'h1' but content "export const A = 1;\n").
    // Seed a symbol pointing at line 1.
    seedSymbol({
      file: "src/a.ts",
      name: "A",
      kind: "const",
      lineStart: 1,
      lineEnd: 1,
    });
    // The bench uses content_hash = 'h1' which DOES NOT match hashContent("export const A = 1;\n"),
    // so the engine will report stale: true. To test stale: false we'd need to update the row's hash.
    const db = openDb();
    try {
      const realHash = (
        require("../hash") as typeof import("../hash")
      ).hashContent("export const A = 1;\n");
      db.run("UPDATE files SET content_hash = ? WHERE path = ?", [
        realHash,
        "src/a.ts",
      ]);
    } finally {
      closeDb(db);
    }
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "snippet",
        arguments: { name: "A" },
      });
      const json = readJson(r);
      expect(json.matches).toHaveLength(1);
      expect(json.matches[0].source).toBe("export const A = 1;");
      expect(json.matches[0].stale).toBe(false);
      expect(json.matches[0].missing).toBe(false);
    } finally {
      await server.close();
    }
  });

  it("snippet flags stale: true when on-disk content drifts from indexed hash", async () => {
    // Bench file content is "export const A = 1;\n" but indexed hash is 'h1' (mismatch).
    seedSymbol({ file: "src/a.ts", name: "A", lineStart: 1, lineEnd: 1 });
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "snippet",
        arguments: { name: "A" },
      });
      const json = readJson(r);
      expect(json.matches[0].stale).toBe(true);
      // Source is still returned per Q-6 settled.
      expect(json.matches[0].source).toBe("export const A = 1;");
    } finally {
      await server.close();
    }
  });

  it("snippet flags missing: true when file is gone on disk", async () => {
    seedSymbol({ file: "src/b.ts", name: "B", lineStart: 1, lineEnd: 1 });
    // src/b.ts is in the indexed `files` but no actual file on disk in bench setup.
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "snippet",
        arguments: { name: "B" },
      });
      const json = readJson(r);
      expect(json.matches[0].missing).toBe(true);
      expect(json.matches[0].source).toBeUndefined();
    } finally {
      await server.close();
    }
  });
});

describe("MCP server — impact tool", () => {
  function seedCallChain() {
    const db = openDb();
    try {
      db.run(
        `INSERT INTO symbols (file_path, name, kind, line_start, line_end, signature, is_exported, is_default_export)
         VALUES
           ('src/a.ts', 'a', 'function', 1, 1, 'function a()', 0, 0),
           ('src/b.ts', 'b', 'function', 1, 1, 'function b()', 0, 0)`,
      );
      db.run(
        `INSERT INTO calls (file_path, caller_name, caller_scope, callee_name, line_start, column_start, column_end)
         VALUES ('src/a.ts', 'a', 'function', 'b', 1, 0, 1)`,
      );
      db.run(
        `INSERT INTO dependencies (from_path, to_path)
         VALUES ('src/a.ts', 'src/b.ts')`,
      );
    } finally {
      closeDb(db);
    }
  }

  it("lists impact in tools/list", async () => {
    const { client, server } = await makeClient();
    try {
      const tools = await client.listTools();
      const names = tools.tools.map((t) => t.name);
      expect(names).toContain("impact");
    } finally {
      await server.close();
    }
  });

  it("impact returns the {target, matches, summary} envelope for a symbol", async () => {
    seedCallChain();
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "impact",
        arguments: { target: "a", direction: "down", depth: 1 },
      });
      const json = readJson(r);
      expect(json.target).toMatchObject({ kind: "symbol", name: "a" });
      expect(json.matches.map((m: { name: string }) => m.name)).toEqual(["b"]);
      expect(json.summary).toMatchObject({
        nodes: 1,
        terminated_by: expect.any(String),
      });
    } finally {
      await server.close();
    }
  });

  it("impact walks file dependencies for a file target", async () => {
    seedCallChain();
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "impact",
        arguments: { target: "src/a.ts", direction: "down" },
      });
      const json = readJson(r);
      expect(json.target.kind).toBe("file");
      expect(
        json.matches.map((m: { file_path: string }) => m.file_path),
      ).toContain("src/b.ts");
    } finally {
      await server.close();
    }
  });

  it("impact summary mode trims matches but keeps summary", async () => {
    seedCallChain();
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "impact",
        arguments: { target: "a", direction: "down", summary: true },
      });
      const json = readJson(r);
      // Summary mode trims `matches` (transport bandwidth saver) but the
      // `summary.nodes` count still reports what was actually found —
      // otherwise CI gates lose the data they care about. Matches that
      // would have been returned: 1 (b).
      expect(json.matches).toEqual([]);
      expect(json.summary.nodes).toBe(1);
    } finally {
      await server.close();
    }
  });

  it("impact in scopes homonym symbols to one defining file", async () => {
    const db = openDb();
    try {
      db.run(
        `INSERT INTO symbols (file_path, name, kind, line_start, line_end, signature, is_exported, is_default_export)
         VALUES
           ('src/a.ts', 'dup', 'function', 1, 1, 'function dup()', 0, 0),
           ('src/b.ts', 'dup', 'function', 1, 1, 'function dup()', 0, 0),
           ('src/a.ts', 'onlyA', 'function', 1, 1, 'function onlyA()', 0, 0),
           ('src/b.ts', 'onlyB', 'function', 1, 1, 'function onlyB()', 0, 0)`,
      );
      db.run(
        `INSERT INTO calls (file_path, caller_name, caller_scope, callee_name, line_start, column_start, column_end)
         VALUES ('src/a.ts', 'dup', 'function', 'onlyA', 1, 0, 1),
                ('src/b.ts', 'dup', 'function', 'onlyB', 1, 0, 1)`,
      );
    } finally {
      closeDb(db);
    }

    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "impact",
        arguments: {
          target: "dup",
          direction: "down",
          via: "calls",
          in: "src/a.ts",
        },
      });
      const json = readJson(r);
      expect(json.target.matched_in).toEqual(["src/a.ts"]);
      expect(json.matches.map((m: { name: string }) => m.name)).toEqual([
        "onlyA",
      ]);
    } finally {
      await server.close();
    }
  });

  it("impact in mismatch returns skipped_scope", async () => {
    const db = openDb();
    try {
      db.run(
        `INSERT INTO symbols (file_path, name, kind, line_start, line_end, signature, is_exported, is_default_export)
         VALUES ('src/a.ts', 'dup', 'function', 1, 1, 'function dup()', 0, 0),
                ('src/b.ts', 'dup', 'function', 1, 1, 'function dup()', 0, 0)`,
      );
    } finally {
      closeDb(db);
    }

    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "impact",
        arguments: { target: "dup", in: "src/z.ts" },
      });
      const json = readJson(r);
      expect(json.matches).toEqual([]);
      expect(json.skipped_scope?.reason).toContain("src/z.ts");
    } finally {
      await server.close();
    }
  });

  it("impact returns isError on non-integer depth (Zod rejects)", async () => {
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "impact",
        arguments: { target: "a", depth: 1.5 },
      });
      expect((r as { isError?: boolean }).isError).toBe(true);
    } finally {
      await server.close();
    }
  });
});

describe("MCP server — affected tool", () => {
  function seedAffectedGraph() {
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
  }

  it("lists affected in tools/list", async () => {
    const { client, server } = await makeClient();
    try {
      const tools = await client.listTools();
      const names = tools.tools.map((t) => t.name);
      expect(names).toContain("affected");
    } finally {
      await server.close();
    }
  });

  it("affected returns transitive test paths for explicit paths", async () => {
    seedAffectedGraph();
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "affected",
        arguments: { paths: ["src/lib/util.ts"] },
      });
      const json = readJson(r);
      expect(json).toEqual([
        {
          test_path: "src/__tests__/util.test.ts",
          impact_depth: 1,
        },
      ]);
    } finally {
      await server.close();
    }
  });

  it("respects CODEMAP_MCP_TOOLS allowlist", async () => {
    const { client, server } = await makeClient({
      CODEMAP_MCP_TOOLS: "query,affected",
    });
    try {
      const tools = await client.listTools();
      const names = tools.tools.map((t) => t.name);
      expect(names).toEqual(expect.arrayContaining(["query", "affected"]));
      expect(names).not.toContain("impact");
    } finally {
      await server.close();
    }
  });

  it("excludes affected when not in CODEMAP_MCP_TOOLS", async () => {
    const { client, server } = await makeClient({
      CODEMAP_MCP_TOOLS: "query,show",
    });
    try {
      const tools = await client.listTools();
      const names = tools.tools.map((t) => t.name);
      expect(names).not.toContain("affected");
    } finally {
      await server.close();
    }
  });

  it("affected with paths: [] returns empty array without git", async () => {
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "affected",
        arguments: { paths: [] },
      });
      const json = readJson(r);
      expect(json).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it("does not record recency when paths: []", async () => {
    const { client, server } = await makeClient();
    try {
      const dbBefore = openDb();
      let before = 0;
      try {
        before =
          dbBefore
            .query<{ run_count: number }>(
              "SELECT run_count FROM recipe_recency WHERE recipe_id = 'affected-tests'",
            )
            .get()?.run_count ?? 0;
      } finally {
        closeDb(dbBefore);
      }
      await client.callTool({ name: "affected", arguments: { paths: [] } });
      const dbAfter = openDb();
      try {
        const after =
          dbAfter
            .query<{ run_count: number }>(
              "SELECT run_count FROM recipe_recency WHERE recipe_id = 'affected-tests'",
            )
            .get()?.run_count ?? 0;
        expect(after).toBe(before);
      } finally {
        closeDb(dbAfter);
      }
    } finally {
      await server.close();
    }
  });

  it("affected returns isError on non-integer max_depth (Zod rejects)", async () => {
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "affected",
        arguments: { paths: ["src/a.ts"], max_depth: 1.5 },
      });
      expect((r as { isError?: boolean }).isError).toBe(true);
    } finally {
      await server.close();
    }
  });

  it("affected reports changed_since in git errors", async () => {
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "affected",
        arguments: { changed_since: "not-a-real-ref-xyz" },
      });
      expect((r as { isError?: boolean }).isError).toBe(true);
      const json = readJson(r);
      expect(json.error).toContain("changed_since");
      expect(json.error).not.toContain("--changed-since");
    } finally {
      await server.close();
    }
  });

  it("records recipe recency after a successful affected run", async () => {
    seedAffectedGraph();
    const { client, server } = await makeClient();
    try {
      await client.callTool({
        name: "affected",
        arguments: { paths: ["src/lib/util.ts"] },
      });
      const db = openDb();
      try {
        const row = db
          .query<{ run_count: number }>(
            "SELECT run_count FROM recipe_recency WHERE recipe_id = 'affected-tests'",
          )
          .get();
        expect(row?.run_count).toBeGreaterThanOrEqual(1);
      } finally {
        closeDb(db);
      }
    } finally {
      await server.close();
    }
  });
});

describe("MCP server — trace / explore / node tools", () => {
  function seedTraceGraph() {
    writeFileSync(
      join(benchDir, "src", "trace.ts"),
      "export function foo() {\n  return bar();\n}\nexport function bar() {\n  return 1;\n}\n",
    );
    const db = openDb();
    try {
      db.run(
        `INSERT INTO files (path, content_hash, size, line_count, language, last_modified, indexed_at)
         VALUES ('src/trace.ts', 'ht', 100, 6, 'typescript', 1, 1)`,
      );
      db.run(
        `INSERT INTO symbols (name, kind, file_path, line_start, line_end, signature, is_exported, parent_name, visibility)
         VALUES ('foo', 'function', 'src/trace.ts', 1, 3, 'foo()', 1, NULL, 'export'),
                ('bar', 'function', 'src/trace.ts', 4, 6, 'bar()', 1, NULL, 'export')`,
      );
      db.run(
        `INSERT INTO calls (file_path, caller_name, caller_scope, callee_name, line_start, column_start, column_end)
         VALUES ('src/trace.ts', 'foo', 'foo', 'bar', 2, 0, 0)`,
      );
    } finally {
      closeDb(db);
    }
  }

  it("lists trace, explore, and node in tools/list", async () => {
    const { client, server } = await makeClient();
    try {
      const tools = await client.listTools();
      const names = tools.tools.map((t) => t.name);
      expect(names).toContain("trace");
      expect(names).toContain("explore");
      expect(names).toContain("node");
    } finally {
      await server.close();
    }
  });

  it("trace returns path and snippets", async () => {
    seedTraceGraph();
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "trace",
        arguments: { from: "foo", to: "bar" },
      });
      const json = readJson(r) as {
        path: { callee_name: string }[];
        snippets: { source?: string }[];
        truncated: boolean;
      };
      expect(json.path).toHaveLength(1);
      expect(json.path[0]?.callee_name).toBe("bar");
      expect(json.snippets.length).toBeGreaterThan(0);
      expect(json.truncated).toBe(false);
    } finally {
      await server.close();
    }
  });

  it("explore merges neighborhoods for multiple names", async () => {
    seedTraceGraph();
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "explore",
        arguments: { names: ["foo", "bar"] },
      });
      const json = readJson(r) as { names: string[]; rows: unknown[] };
      expect(json.names).toEqual(["foo", "bar"]);
      expect(json.rows.length).toBeGreaterThan(0);
    } finally {
      await server.close();
    }
  });

  it("node returns center + neighborhood", async () => {
    seedTraceGraph();
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "node",
        arguments: { name: "foo", include_snippets: true },
      });
      const json = readJson(r) as {
        center: { matches: { name: string }[] };
        neighborhood: { name: string }[];
        snippets: unknown[];
      };
      expect(json.center.matches[0]?.name).toBe("foo");
      expect(json.neighborhood.some((row) => row.name === "bar")).toBe(true);
      expect(json.snippets.length).toBeGreaterThan(0);
    } finally {
      await server.close();
    }
  });

  it("trace returns isError on non-integer max_depth (Zod rejects)", async () => {
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "trace",
        arguments: { from: "a", to: "b", max_depth: 1.5 },
      });
      expect((r as { isError?: boolean }).isError).toBe(true);
    } finally {
      await server.close();
    }
  });

  it("trace returns isError when from is missing (Zod rejects)", async () => {
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "trace",
        arguments: { to: "b" },
      });
      expect((r as { isError?: boolean }).isError).toBe(true);
    } finally {
      await server.close();
    }
  });

  it("trace returns isError when to is missing (Zod rejects)", async () => {
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "trace",
        arguments: { from: "a" },
      });
      expect((r as { isError?: boolean }).isError).toBe(true);
    } finally {
      await server.close();
    }
  });

  it("explore returns isError on empty names array", async () => {
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "explore",
        arguments: { names: [] },
      });
      expect((r as { isError?: boolean }).isError).toBe(true);
    } finally {
      await server.close();
    }
  });

  it("trace sets truncated when budget_chars is tiny", async () => {
    seedTraceGraph();
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "trace",
        arguments: { from: "foo", to: "bar", budget_chars: 1 },
      });
      const json = readJson(r) as {
        truncated: boolean;
        truncation?: { snippets?: boolean };
      };
      expect(json.truncated).toBe(true);
      expect(json.truncation?.snippets).toBe(true);
    } finally {
      await server.close();
    }
  });

  it("explore sets truncation.rows on large index without row transport override", async () => {
    seedWideExploreGraph(130);
    const db = openDb();
    try {
      seedBulkExploreFiles(db, 5000);
    } finally {
      closeDb(db);
    }
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "explore",
        arguments: { names: ["hub"], budget_chars: 15_000 },
      });
      const json = readJson(r) as {
        rows: unknown[];
        truncation?: { rows?: boolean; snippets?: boolean };
      };
      expect(json.rows.length).toBeLessThanOrEqual(125);
      expect(json.truncation?.rows).toBe(true);
      expect(json.truncation?.snippets).toBeUndefined();
    } finally {
      await server.close();
    }
  });

  it("node sets truncated when budget_chars is tiny", async () => {
    seedTraceGraph();
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "node",
        arguments: { name: "foo", include_snippets: true, budget_chars: 1 },
      });
      const json = readJson(r) as {
        truncated: boolean;
        truncation?: { snippets?: boolean };
      };
      expect(json.truncated).toBe(true);
      expect(json.truncation?.snippets).toBe(true);
    } finally {
      await server.close();
    }
  });

  function seedBulkExploreFiles(
    db: ReturnType<typeof openDb>,
    count: number,
  ): void {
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

  function seedWideExploreGraph(calleeCount: number): void {
    const bodyLines = [`export function hub() {`];
    for (let i = 0; i < calleeCount; i++) {
      bodyLines.push(`  fn${i}();`);
    }
    bodyLines.push("}");
    for (let i = 0; i < calleeCount; i++) {
      bodyLines.push(`export function fn${i}() { return ${i}; }`);
    }
    writeFileSync(
      join(benchDir, "src", "wide.ts"),
      `${bodyLines.join("\n")}\n`,
    );
    const db = openDb();
    try {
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

  it("records recipe recency after trace and explore", async () => {
    seedTraceGraph();
    const { client, server } = await makeClient();
    try {
      await client.callTool({
        name: "trace",
        arguments: { from: "foo", to: "bar" },
      });
      await client.callTool({
        name: "explore",
        arguments: { names: ["foo"] },
      });
      const db = openDb();
      try {
        const callPath = db
          .query<{ run_count: number }>(
            "SELECT run_count FROM recipe_recency WHERE recipe_id = 'call-path'",
          )
          .get();
        const neighborhood = db
          .query<{ run_count: number }>(
            "SELECT run_count FROM recipe_recency WHERE recipe_id = 'symbol-neighborhood'",
          )
          .get();
        expect(callPath?.run_count).toBeGreaterThanOrEqual(1);
        expect(neighborhood?.run_count).toBeGreaterThanOrEqual(1);
      } finally {
        closeDb(db);
      }
    } finally {
      await server.close();
    }
  });

  it("respects CODEMAP_MCP_TOOLS allowlist for trace tools", async () => {
    const { client, server } = await makeClient({
      CODEMAP_MCP_TOOLS: "query,trace",
    });
    try {
      const tools = await client.listTools();
      const names = tools.tools.map((t) => t.name);
      expect(names).toContain("trace");
      expect(names).not.toContain("explore");
      expect(names).not.toContain("node");
    } finally {
      await server.close();
    }
  });
});

describe("MCP server — apply tools", () => {
  function seedRenameApplyTarget(root: string): void {
    writeFileSync(
      join(root, "src", "rename-target.ts"),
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
        `INSERT INTO symbols (file_path, name, kind, line_start, line_end, signature, is_exported, is_default_export, name_column_start)
         VALUES ('src/rename-target.ts', 'runQuery', 'function', 1, 1, 'runQuery()', 1, 0, 16)`,
      );
    } finally {
      closeDb(db);
    }
  }

  it("lists apply, apply_rows, and apply_diff_input", async () => {
    const { client, server } = await makeClient();
    try {
      const tools = await client.listTools();
      const names = tools.tools.map((t) => t.name);
      expect(names).toContain("apply");
      expect(names).toContain("apply_rows");
      expect(names).toContain("apply_diff_input");
    } finally {
      await server.close();
    }
  });

  it("apply dry_run returns the apply envelope", async () => {
    seedRenameApplyTarget(benchDir);
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "apply",
        arguments: {
          recipe: "rename-preview",
          params: { old: "runQuery", new: "runQry", kind: "function" },
          dry_run: true,
        },
      });
      const json = readJson(r);
      expect(json.mode).toBe("dry-run");
      expect(json.applied).toBe(false);
      expect(json.summary.rows).toBeGreaterThanOrEqual(1);
    } finally {
      await server.close();
    }
  });

  it("apply_rows dry_run returns the apply envelope", async () => {
    seedRenameApplyTarget(benchDir);
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "apply_rows",
        arguments: {
          rows: [
            {
              file_path: "src/rename-target.ts",
              line_start: 1,
              before_pattern: "runQuery",
              after_pattern: "runQry",
            },
          ],
          dry_run: true,
        },
      });
      const json = readJson(r);
      expect(json.mode).toBe("dry-run");
      expect(json.applied).toBe(false);
    } finally {
      await server.close();
    }
  });

  it("apply_rows keeps extra recipe columns — an anchored row applies", async () => {
    const source = "export const A = 1;\n";
    writeFileSync(join(benchDir, "src", "a.ts"), source);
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
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "apply_rows",
        arguments: { rows: [anchored], dry_run: true },
      });
      const json = readJson(r);
      expect(json.conflicts).toEqual([]);
      expect(json.applied).toBe(false);
    } finally {
      await server.close();
    }
  });

  it("apply_diff_input dry_run parses unified diff text", async () => {
    seedRenameApplyTarget(benchDir);
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "apply_diff_input",
        arguments: {
          diff_text: `diff --git a/src/rename-target.ts b/src/rename-target.ts
--- a/src/rename-target.ts
+++ b/src/rename-target.ts
@@ -1,1 +1,1 @@
-export function runQuery() {}
+export function runQry() {}
`,
          dry_run: true,
        },
      });
      const json = readJson(r);
      expect(json.mode).toBe("dry-run");
      expect(json.summary.rows).toBeGreaterThanOrEqual(1);
    } finally {
      await server.close();
    }
  });

  it("apply_diff_input refuses unsupported hunks and non-diff text without writing", async () => {
    const path = join(benchDir, "src", "diff-target.ts");
    const source = "a\nb\n";
    writeFileSync(path, source, "utf8");
    const { client, server } = await makeClient();
    try {
      const insertion = await client.callTool({
        name: "apply_diff_input",
        arguments: {
          yes: true,
          diff_text: `--- a/src/diff-target.ts
+++ b/src/diff-target.ts
@@ -1,2 +1,3 @@
 a
+inserted
 b
`,
        },
      });
      expect(insertion.isError).toBe(true);
      const insertionText =
        (insertion.content as { text: string }[])[0]?.text ?? "";
      expect(insertionText).toContain("src/diff-target.ts");
      expect(insertionText).toContain("hunk");
      expect(insertionText).toContain("git apply");
      expect(readFileSync(path, "utf8")).toBe(source);

      const notDiff = await client.callTool({
        name: "apply_diff_input",
        arguments: { dry_run: true, diff_text: "this is not a diff\n" },
      });
      expect(notDiff.isError).toBe(true);
      const notDiffText =
        (notDiff.content as { text: string }[])[0]?.text ?? "";
      expect(notDiffText).toContain("unified diff");
      expect(readFileSync(path, "utf8")).toBe(source);
    } finally {
      await server.close();
    }
  });

  it("apply rejects write without yes (Q6)", async () => {
    seedRenameApplyTarget(benchDir);
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "apply",
        arguments: {
          recipe: "rename-preview",
          params: { old: "runQuery", new: "runQry" },
        },
      });
      expect(r.isError).toBe(true);
      const text = (r.content as { text: string }[])[0]?.text ?? "";
      expect(text).toContain("yes: true");
    } finally {
      await server.close();
    }
  });

  it("apply yes:true writes disk via MCP", async () => {
    seedRenameApplyTarget(benchDir);
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "apply",
        arguments: {
          recipe: "rename-preview",
          params: { old: "runQuery", new: "runQry", kind: "function" },
          yes: true,
        },
      });
      const json = readJson(r);
      expect(json.applied).toBe(true);
      expect(
        readFileSync(join(benchDir, "src", "rename-target.ts"), "utf8"),
      ).toBe("export function runQry() {}\n");
    } finally {
      await server.close();
    }
  });
});

it("advertises gate as read-only and idempotent when allowlisted", async () => {
  const { client, server } = await makeClient({ CODEMAP_MCP_TOOLS: "gate" });
  try {
    const { tools } = await client.listTools();
    expect(tools.map(({ name }) => name)).toEqual(["gate"]);
    expect(tools[0]?.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    });
  } finally {
    await server.close();
  }
});

describe("MCP server — ingest payload confinement (#397)", () => {
  it.skipIf(!canCreateSymlinks())(
    "ingest_churn refuses payload paths that escape the project root",
    async () => {
      const outside = createOutsidePayload(
        benchDir,
        "churn.json",
        "SECRET-CHURN-BYTES not json",
      );
      linkOutside(benchDir, "escalate-churn.json", outside.absPath);
      const { client, server } = await makeClient();
      try {
        for (const path of [
          outside.escapePath,
          outside.absPath,
          "escalate-churn.json",
        ]) {
          const r = await client.callTool({
            name: "ingest_churn",
            arguments: { path },
          });
          expect((r as { isError?: boolean }).isError).toBe(true);
          const body = readJson(r) as { error: string };
          expect(body.error).toMatch(/project root/);
          expect(body.error).not.toMatch(/not valid JSON/);
          expect(body.error).not.toContain("SECRET-CHURN-BYTES");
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
        await server.close();
        rmSync(outside.dir, { recursive: true, force: true });
      }
    },
  );

  it("ingest_churn parse errors never echo file content", async () => {
    writeFileSync(join(benchDir, "bad-churn.json"), "SECRET-CHURN-BYTES");
    const { client, server } = await makeClient();
    try {
      const r = await client.callTool({
        name: "ingest_churn",
        arguments: { path: "bad-churn.json" },
      });
      expect((r as { isError?: boolean }).isError).toBe(true);
      const body = readJson(r) as { error: string };
      expect(body.error).toMatch(/not valid JSON/);
      expect(body.error).not.toContain("SECRET-CHURN-BYTES");
    } finally {
      await server.close();
    }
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
      const { client, server } = await makeClient();
      try {
        for (const path of [
          outside.escapePath,
          outside.absPath,
          "escalate-coverage.json",
        ]) {
          const r = await client.callTool({
            name: "ingest_coverage",
            arguments: { path },
          });
          expect((r as { isError?: boolean }).isError).toBe(true);
          const body = readJson(r) as { error: string };
          expect(body.error).toMatch(/project root/);
          expect(body.error).not.toMatch(/not valid JSON/);
          expect(body.error).not.toContain("SECRET-COVERAGE-BYTES");
        }
        const runtime = await client.callTool({
          name: "ingest_coverage",
          arguments: { path: outside.dir, runtime: true },
        });
        expect((runtime as { isError?: boolean }).isError).toBe(true);
        expect((readJson(runtime) as { error: string }).error).toMatch(
          /project root/,
        );
      } finally {
        await server.close();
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
    const { client, server } = await makeClient();
    try {
      for (const args of [
        { path: "bad-coverage-final.json" },
        { path: "bad-v8", runtime: true },
      ]) {
        const r = await client.callTool({
          name: "ingest_coverage",
          arguments: args,
        });
        expect((r as { isError?: boolean }).isError).toBe(true);
        const body = readJson(r) as { error: string };
        expect(body.error).toMatch(/not valid JSON/);
        expect(body.error).not.toContain("SECRET-COVERAGE-BYTES");
      }
    } finally {
      await server.close();
    }
  });
});
