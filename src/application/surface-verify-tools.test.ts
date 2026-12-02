import { afterEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { resolveCodemapConfig } from "../config";
import { initCodemap } from "../runtime";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";
import type { DecisionSurfaceDocument } from "./decision-surface";
import { handleRequest } from "./http-server";
import { createMcpServer } from "./mcp-server";
import { MCP_TOOL_ANNOTATIONS } from "./mcp-tool-annotations";
import { _resetRecipesCacheForTests } from "./query-recipes";
import { handleDecisionSurface, handleVerify } from "./tool-handlers";

installCodemapTestTeardown();

const ENTRY = join(import.meta.dir, "..", "index.ts");
const FABRICATED = `sig_${"0".repeat(32)}`;

/** One source file + two recipes: `entry` (no params) and `by-name` (2 params). */
function makeProject(): string {
  const root = mkdtempSync(join(tmpdir(), "surface-verify-tools-"));
  mkdirSync(join(root, "src"), { recursive: true });
  const recipes = join(root, ".codemap", "recipes");
  mkdirSync(recipes, { recursive: true });
  writeFileSync(
    join(recipes, "entry.sql"),
    "SELECT file_path, name, kind, line_start, line_end FROM symbols WHERE name = 'entry' ORDER BY file_path",
  );
  writeFileSync(
    join(recipes, "by-name.sql"),
    "SELECT file_path, name FROM symbols WHERE name = ? AND kind = ?",
  );
  writeFileSync(
    join(recipes, "by-name.md"),
    "---\nparams:\n  - name: symbol_name\n    type: string\n    required: true\n  - name: symbol_kind\n    type: string\n---\nLook up a symbol.\n",
  );
  writeFileSync(
    join(root, "src", "entry.ts"),
    "export function entry() { return 1; }\n",
  );
  return root;
}

function cliRun(root: string, ...args: string[]) {
  const result = Bun.spawnSync([
    process.execPath,
    ENTRY,
    "--root",
    root,
    ...args,
  ]);
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

function bootInProcess(root: string): void {
  initCodemap(resolveCodemapConfig(root, { autoIndex: false }));
  _resetRecipesCacheForTests();
}

function stripFreshness(payload: unknown): Record<string, unknown> {
  const obj = payload as Record<string, unknown>;
  const copy = { ...obj };
  delete copy["index_freshness"];
  return copy;
}

async function makeMcpClient(root: string) {
  const server = createMcpServer({ version: "0.0.0-test", root });
  const client = new Client({ name: "t", version: "0.0.0" });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
  return { client, server };
}

async function callMcp(
  client: Client,
  name: string,
  args: unknown,
): Promise<{ isError: boolean; payload: Record<string, unknown> }> {
  const result = (await client.callTool({
    name,
    arguments: args as Record<string, unknown>,
  })) as {
    isError?: boolean;
    content?: Array<{ type?: string; text?: string }>;
  };
  const first = result.content?.[0];
  if (first?.type !== "text" || first.text === undefined) {
    throw new Error(`expected text content from ${name}`);
  }
  return {
    isError: result.isError === true,
    payload: JSON.parse(first.text) as Record<string, unknown>,
  };
}

async function startHttpServer(root: string): Promise<{
  port: number;
  close: () => Promise<void>;
}> {
  const serverRef: Server = createServer((req, res) => {
    void handleRequest(req, res, {
      version: "0.0.0-test",
      root,
      host: "127.0.0.1",
      port: 0,
      token: undefined,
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

async function postHttpTool(
  port: number,
  name: string,
  body: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`http://127.0.0.1:${port}/tool/${name}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return {
    status: res.status,
    json: (await res.json()) as Record<string, unknown>,
  };
}

let projectRoot: string | undefined;
let mcpServer: Awaited<ReturnType<typeof makeMcpClient>>["server"] | undefined;
let httpHandle: { port: number; close: () => Promise<void> } | undefined;

afterEach(async () => {
  await mcpServer?.close();
  mcpServer = undefined;
  await httpHandle?.close();
  httpHandle = undefined;
  if (projectRoot !== undefined) {
    rmSync(projectRoot, { recursive: true, force: true });
    projectRoot = undefined;
  }
  _resetRecipesCacheForTests();
});

/** Write a surface with the real CLI and return its parsed document. */
function cliSurface(
  root: string,
  surfacePath: string,
): DecisionSurfaceDocument {
  const written = cliRun(
    root,
    "query",
    "--json",
    "--recipe",
    "entry",
    "--surface",
    surfacePath,
  );
  expect(written.exitCode, written.stderr).toBe(0);
  return JSON.parse(readFileSync(surfacePath, "utf8"));
}

describe("decision_surface — handler", () => {
  it("returns the surface document for a recipe, deep-equal to the CLI file", () => {
    const root = makeProject();
    projectRoot = root;
    const surfacePath = join(root, "surface.json");
    const expected = cliSurface(root, surfacePath);

    bootInProcess(root);
    const result = handleDecisionSurface({ recipe: "entry" }, root);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(stripFreshness(result.payload)).toEqual(
      expected as unknown as Record<string, unknown>,
    );
  });

  it("returns the surface for ad-hoc SQL with the statement in recipe.sql", () => {
    const root = makeProject();
    projectRoot = root;
    const surfacePath = join(root, "surface.json");
    const sql =
      "SELECT file_path, name, kind FROM symbols WHERE name = 'entry'";
    const written = cliRun(
      root,
      "query",
      "--json",
      "--surface",
      surfacePath,
      sql,
    );
    expect(written.exitCode, written.stderr).toBe(0);
    const expected = JSON.parse(readFileSync(surfacePath, "utf8"));

    bootInProcess(root);
    const result = handleDecisionSurface({ sql }, root);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const doc = stripFreshness(result.payload);
    expect(doc).toEqual(expected);
    expect((doc as { recipe: unknown }).recipe).toEqual({
      id: null,
      sql,
      identity: null,
    });
  });

  it("normalises a 2-parameter recipe exactly like the CLI", () => {
    const root = makeProject();
    projectRoot = root;
    const surfacePath = join(root, "surface.json");
    const written = cliRun(
      root,
      "query",
      "--json",
      "--recipe",
      "by-name",
      "--params",
      "symbol_kind=function,symbol_name=entry",
      "--surface",
      surfacePath,
    );
    expect(written.exitCode, written.stderr).toBe(0);
    const expected = JSON.parse(readFileSync(surfacePath, "utf8"));

    bootInProcess(root);
    const result = handleDecisionSurface(
      {
        recipe: "by-name",
        params: { symbol_kind: "function", symbol_name: "entry" },
      },
      root,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const doc = stripFreshness(result.payload) as {
      params: Record<string, string>;
      param_order: string[];
    };
    expect(doc).toEqual(expected);
    expect(doc.params).toEqual({
      symbol_kind: "function",
      symbol_name: "entry",
    });
    expect(doc.param_order).toEqual(["symbol_name", "symbol_kind"]);
  });

  it("requires exactly one of recipe or sql and writes no file", () => {
    const root = makeProject();
    projectRoot = root;
    cliSurface(root, join(root, "seed.json"));
    bootInProcess(root);

    const neither = handleDecisionSurface({}, root);
    expect(neither.ok).toBe(false);
    if (neither.ok) return;
    expect(neither.error).toBe(
      "decision_surface: pass exactly one of `sql` or `recipe`.",
    );

    const both = handleDecisionSurface(
      { recipe: "entry", sql: "SELECT 1" },
      root,
    );
    expect(both.ok).toBe(false);
    if (both.ok) return;
    expect(both.error).toBe(
      "decision_surface: pass exactly one of `sql` or `recipe`.",
    );

    const good = handleDecisionSurface({ recipe: "entry" }, root);
    expect(good.ok).toBe(true);
    // The tool never takes a path — nothing appears under the project.
    expect(existsSync(join(root, "surface.json"))).toBe(false);
  });

  it("filters by changed_since exactly like the CLI --changed-since", () => {
    const root = makeProject();
    projectRoot = root;
    writeFileSync(join(root, "src", "other.ts"), "export const other = 1;\n");
    const git = (args: string[]): void => {
      const r = spawnSync("git", args, { cwd: root });
      if (r.status !== 0) throw new Error(r.stderr.toString());
    };
    git(["init", "-q", "-b", "main"]);
    git(["config", "user.email", "t@example.com"]);
    git(["config", "user.name", "T"]);
    git(["config", "commit.gpgsign", "false"]);
    git(["add", "."]);
    git(["commit", "-m", "init", "--no-gpg-sign"]);
    // Only src/entry.ts diverges from HEAD; src/other.ts stays clean.
    writeFileSync(
      join(root, "src", "entry.ts"),
      "export function entry() { return 2; }\n",
    );

    const sql = "SELECT file_path, name, kind FROM symbols ORDER BY file_path";
    const surfacePath = join(root, "surface.json");
    const written = cliRun(
      root,
      "query",
      "--json",
      "--surface",
      surfacePath,
      "--changed-since",
      "HEAD",
      sql,
    );
    expect(written.exitCode, written.stderr).toBe(0);
    const expected = JSON.parse(readFileSync(surfacePath, "utf8")) as {
      row_count: number;
    };
    expect(expected.row_count).toBe(1);

    bootInProcess(root);
    const result = handleDecisionSurface({ sql, changed_since: "HEAD" }, root);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(stripFreshness(result.payload)).toEqual(expected);
  });

  it("reports an unknown recipe like the CLI does", () => {
    const root = makeProject();
    projectRoot = root;
    bootInProcess(root);
    const result = handleDecisionSurface({ recipe: "nope" }, root);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain('unknown recipe "nope"');
  });

  it("refuses VACUUM INTO, ATTACH and a writing CTE without creating a file", () => {
    const root = makeProject();
    projectRoot = root;
    bootInProcess(root);

    const evil = join(root, "evil.db");
    for (const sql of [
      `VACUUM INTO '${evil}'`,
      `ATTACH '${evil}' AS evil`,
      `WITH x AS (INSERT INTO symbols (file_path, name) VALUES ('src/e.ts', 'evil') RETURNING *) SELECT * FROM x`,
    ]) {
      const result = handleDecisionSurface({ sql }, root);
      expect(result.ok, sql).toBe(false);
      if (result.ok) return;
      expect(result.error, sql).toBeTruthy();
    }
    expect(existsSync(evil)).toBe(false);
  });
});

describe("verify — handler", () => {
  it("reports a citation valid, matching the CLI report", () => {
    const root = makeProject();
    projectRoot = root;
    const surfacePath = join(root, "surface.json");
    const surface = cliSurface(root, surfacePath);
    const signalId = surface.rows[0]!.signal_id;

    const cli = cliRun(
      root,
      "verify",
      "--surface",
      surfacePath,
      "--cite",
      signalId,
      "--json",
    );
    expect(cli.exitCode, cli.stdout).toBe(0);
    const cliReport = JSON.parse(cli.stdout);

    bootInProcess(root);
    const result = handleVerify({ surface, cite: [signalId] });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const toolReport = stripFreshness(result.payload);
    expect(toolReport.ok).toBe(true);
    expect(toolReport.counts).toEqual(cliReport.counts);
    expect(toolReport.citations).toEqual(cliReport.citations);
    expect(toolReport.surface_version).toBe(cliReport.surface_version);
  });

  it("scans text for sig_ tokens like the CLI --doc", () => {
    const root = makeProject();
    projectRoot = root;
    const surfacePath = join(root, "surface.json");
    const surface = cliSurface(root, surfacePath);
    const signalId = surface.rows[0]!.signal_id;

    bootInProcess(root);
    const result = handleVerify({
      surface,
      text: `Dead export [codemap:${signalId}] — see the review.`,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const report = stripFreshness(result.payload) as {
      counts: Record<string, number>;
      citations: Array<{ status: string; signal_id: string }>;
    };
    expect(report.counts).toEqual({
      total: 1,
      valid: 1,
      stale: 0,
      unknown: 0,
    });
    expect(report.citations[0]!.status).toBe("valid");
    expect(report.citations[0]!.signal_id).toBe(signalId);
  });

  it("reports stale after an edit, matching the CLI", () => {
    const root = makeProject();
    projectRoot = root;
    const surfacePath = join(root, "surface.json");
    const surface = cliSurface(root, surfacePath);
    const signalId = surface.rows[0]!.signal_id;

    writeFileSync(
      join(root, "src", "entry.ts"),
      "export function entry() { return 2; }\n",
    );
    const reindexed = cliRun(root, "--full");
    expect(reindexed.exitCode, reindexed.stderr).toBe(0);

    const cli = cliRun(
      root,
      "verify",
      "--surface",
      surfacePath,
      "--cite",
      signalId,
      "--json",
    );
    expect(cli.exitCode, cli.stdout).toBe(1);
    const cliReport = JSON.parse(cli.stdout);
    expect(cliReport.citations[0].status).toBe("stale");

    bootInProcess(root);
    const result = handleVerify({ surface, cite: [signalId] });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const toolReport = stripFreshness(result.payload);
    expect(toolReport.ok).toBe(false);
    expect(toolReport.counts).toEqual(cliReport.counts);
    expect(toolReport.citations).toEqual(cliReport.citations);
  });

  it("reports an invented id unknown (not-in-surface), matching the CLI", () => {
    const root = makeProject();
    projectRoot = root;
    const surfacePath = join(root, "surface.json");
    const surface = cliSurface(root, surfacePath);

    const cli = cliRun(
      root,
      "verify",
      "--surface",
      surfacePath,
      "--cite",
      FABRICATED,
      "--json",
    );
    expect(cli.exitCode, cli.stdout).toBe(1);
    const cliReport = JSON.parse(cli.stdout);
    expect(cliReport.citations[0].status).toBe("unknown");

    bootInProcess(root);
    const result = handleVerify({ surface, cite: [FABRICATED] });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const toolReport = stripFreshness(result.payload);
    expect(toolReport.counts).toEqual(cliReport.counts);
    expect(toolReport.citations).toEqual(cliReport.citations);
  });

  it("rejects bad input with the CLI's messages", () => {
    const root = makeProject();
    projectRoot = root;
    const surfacePath = join(root, "surface.json");
    const surface = cliSurface(root, surfacePath);
    const signalId = surface.rows[0]!.signal_id;

    bootInProcess(root);

    const none = handleVerify({ surface });
    expect(none.ok).toBe(false);
    if (!none.ok) {
      expect(none.error).toBe(
        "codemap verify: nothing to check. Pass --cite <signal_id> and/or --doc <path>.",
      );
    }

    const badId = handleVerify({ surface, cite: ["not-a-signal-id"] });
    expect(badId.ok).toBe(false);
    if (!badId.ok) {
      expect(badId.error).toBe(
        'codemap verify: --cite "not-a-signal-id" is not a signal_id. Cite the `sig_` id exactly as the surface records it.',
      );
    }

    const tampered = {
      ...surface,
      version: 999,
    } as unknown as DecisionSurfaceDocument;
    const badVersion = handleVerify({ surface: tampered, cite: [signalId] });
    expect(badVersion.ok).toBe(false);
    if (!badVersion.ok) {
      const tamperedPath = join(root, "tampered.json");
      writeFileSync(tamperedPath, JSON.stringify(tampered));
      const cli = cliRun(
        root,
        "verify",
        "--surface",
        tamperedPath,
        "--cite",
        signalId,
        "--json",
      );
      expect(cli.exitCode).toBe(2);
      const cliError = (JSON.parse(cli.stdout) as { error: string }).error;
      // The CLI names the file; the inline tool cannot (no path exists).
      expect(badVersion.error).toBe(cliError.replace(` "${tamperedPath}"`, ""));
    }

    // Params recorded for a recipe that declares none cannot bind.
    const unbindable = {
      ...surface,
      params: { bogus: "x" },
      param_order: [],
    } as unknown as DecisionSurfaceDocument;
    const badParams = handleVerify({ surface: unbindable, cite: [signalId] });
    expect(badParams.ok).toBe(false);
    if (!badParams.ok) {
      expect(badParams.error).toContain(
        'recipe "entry" is not available (or declares no params)',
      );
    }
  });

  it("refuses to re-run a surface whose SQL is not read-only", () => {
    const root = makeProject();
    projectRoot = root;
    const surfacePath = join(root, "surface.json");
    const surface = cliSurface(root, surfacePath);

    bootInProcess(root);
    const evil = join(root, "evil.db");
    const hostile = {
      ...surface,
      recipe: { ...surface.recipe, sql: `VACUUM INTO '${evil}'` },
    };
    const result = handleVerify({ surface: hostile, cite: [FABRICATED] });
    expect(result.ok).toBe(false);
    expect(existsSync(evil)).toBe(false);
  });
});

describe("decision_surface — MCP + HTTP", () => {
  it("serves the same document through callTool and POST /tool", async () => {
    const root = makeProject();
    projectRoot = root;
    const surfacePath = join(root, "surface.json");
    const expected = cliSurface(root, surfacePath);

    bootInProcess(root);

    const { client, server } = await makeMcpClient(root);
    mcpServer = server;
    const mcp = await callMcp(client, "decision_surface", { recipe: "entry" });
    expect(mcp.isError).toBe(false);
    expect(stripFreshness(mcp.payload)).toEqual(
      expected as unknown as Record<string, unknown>,
    );

    httpHandle = await startHttpServer(root);
    const http = await postHttpTool(httpHandle.port, "decision_surface", {
      recipe: "entry",
    });
    expect(http.status).toBe(200);
    expect(stripFreshness(http.json)).toEqual(
      expected as unknown as Record<string, unknown>,
    );
  });

  it("accepts params over the wire for the 2-parameter recipe", async () => {
    const root = makeProject();
    projectRoot = root;
    const surfacePath = join(root, "surface.json");
    const written = cliRun(
      root,
      "query",
      "--json",
      "--recipe",
      "by-name",
      "--params",
      "symbol_kind=function,symbol_name=entry",
      "--surface",
      surfacePath,
    );
    expect(written.exitCode, written.stderr).toBe(0);
    const expected = JSON.parse(readFileSync(surfacePath, "utf8"));

    bootInProcess(root);
    const { client, server } = await makeMcpClient(root);
    mcpServer = server;
    const mcp = await callMcp(client, "decision_surface", {
      recipe: "by-name",
      params: { symbol_kind: "function", symbol_name: "entry" },
    });
    expect(mcp.isError).toBe(false);
    expect(stripFreshness(mcp.payload)).toEqual(
      expected as unknown as Record<string, unknown>,
    );

    httpHandle = await startHttpServer(root);
    const http = await postHttpTool(httpHandle.port, "decision_surface", {
      recipe: "by-name",
      params: { symbol_kind: "function", symbol_name: "entry" },
    });
    expect(http.status).toBe(200);
    expect(stripFreshness(http.json)).toEqual(
      expected as unknown as Record<string, unknown>,
    );
  });

  it("refuses VACUUM INTO over the wire and creates no file", async () => {
    const root = makeProject();
    projectRoot = root;
    cliSurface(root, join(root, "surface.json"));

    bootInProcess(root);
    const evil = join(root, "evil.db");

    const { client, server } = await makeMcpClient(root);
    mcpServer = server;
    const mcp = await callMcp(client, "decision_surface", {
      sql: `VACUUM INTO '${evil}'`,
    });
    expect(mcp.isError).toBe(true);

    httpHandle = await startHttpServer(root);
    const http = await postHttpTool(httpHandle.port, "decision_surface", {
      sql: `VACUUM INTO '${evil}'`,
    });
    expect(http.status).toBe(400);
    expect(existsSync(evil)).toBe(false);
  });
});

describe("verify — MCP + HTTP", () => {
  it("returns the CLI report through callTool and POST /tool", async () => {
    const root = makeProject();
    projectRoot = root;
    const surfacePath = join(root, "surface.json");
    const surface = cliSurface(root, surfacePath);
    const signalId = surface.rows[0]!.signal_id;

    const cli = cliRun(
      root,
      "verify",
      "--surface",
      surfacePath,
      "--cite",
      signalId,
      "--json",
    );
    expect(cli.exitCode, cli.stdout).toBe(0);
    const cliReport = JSON.parse(cli.stdout);

    bootInProcess(root);

    const { client, server } = await makeMcpClient(root);
    mcpServer = server;
    const mcp = await callMcp(client, "verify", { surface, cite: [signalId] });
    expect(mcp.isError).toBe(false);
    const mcpReport = stripFreshness(mcp.payload);
    expect(mcpReport.counts).toEqual(cliReport.counts);
    expect(mcpReport.citations).toEqual(cliReport.citations);

    httpHandle = await startHttpServer(root);
    const http = await postHttpTool(httpHandle.port, "verify", {
      surface,
      cite: [signalId],
    });
    expect(http.status).toBe(200);
    const httpReport = stripFreshness(http.json);
    expect(httpReport.counts).toEqual(cliReport.counts);
    expect(httpReport.citations).toEqual(cliReport.citations);
  });

  it("treats stale and unknown cites as a result, not a transport error", async () => {
    const root = makeProject();
    projectRoot = root;
    const surfacePath = join(root, "surface.json");
    const surface = cliSurface(root, surfacePath);

    bootInProcess(root);
    const { client, server } = await makeMcpClient(root);
    mcpServer = server;

    const mcpUnknown = await callMcp(client, "verify", {
      surface,
      cite: [FABRICATED],
    });
    expect(mcpUnknown.isError).toBe(false);
    expect(
      (mcpUnknown.payload["citations"] as Array<{ status: string }>)[0]!.status,
    ).toBe("unknown");

    httpHandle = await startHttpServer(root);
    const httpUnknown = await postHttpTool(httpHandle.port, "verify", {
      surface,
      cite: [FABRICATED],
    });
    expect(httpUnknown.status).toBe(200);
    expect(
      (httpUnknown.json["citations"] as Array<{ status: string }>)[0]!.status,
    ).toBe("unknown");
  });

  it("accepts inline text over the wire like --doc", async () => {
    const root = makeProject();
    projectRoot = root;
    const surfacePath = join(root, "surface.json");
    const surface = cliSurface(root, surfacePath);
    const signalId = surface.rows[0]!.signal_id;

    bootInProcess(root);
    const { client, server } = await makeMcpClient(root);
    mcpServer = server;
    const mcp = await callMcp(client, "verify", {
      surface,
      text: `Finding: \`sig_${signalId.slice(4)}\``,
    });
    expect(mcp.isError).toBe(false);
    expect(
      (mcp.payload["citations"] as Array<{ status: string }>)[0]!.status,
    ).toBe("valid");
  });
});

describe("tool registration", () => {
  it("exposes decision_surface and verify as read-only tools", () => {
    expect(MCP_TOOL_ANNOTATIONS.decision_surface).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    });
    expect(MCP_TOOL_ANNOTATIONS.verify).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    });
  });
});
