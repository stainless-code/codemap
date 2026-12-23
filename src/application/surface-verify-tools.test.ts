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
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { resolveCodemapConfig } from "../config";
import { closeDb, createTables, openDb } from "../db";
import { configureResolver } from "../resolver";
import { getProjectRoot, getTsconfigPath, initCodemap } from "../runtime";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";
import type { DecisionSurfaceDocument } from "./decision-surface";
import { handleRequest } from "./http-server";
import { markFullCoverage } from "./index-coverage";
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
  // Pass `process.env` explicitly: by default Bun hands the child the original
  // environment, with the GIT_* variables the test preload removed.
  const result = Bun.spawnSync(
    [process.execPath, ENTRY, "--root", root, ...args],
    { env: { ...process.env } },
  );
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

async function postHttpToolRaw(
  port: number,
  name: string,
  text: string,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`http://127.0.0.1:${port}/tool/${name}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: text,
  });
  return {
    status: res.status,
    json: (await res.json()) as Record<string, unknown>,
  };
}

/** POST with chunked transfer encoding and no content length. */
async function postHttpChunked(
  port: number,
  name: string,
  chunks: readonly string[],
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path: `/tool/${name}`,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Transfer-Encoding": "chunked",
        },
      },
      (res) => {
        const parts: string[] = [];
        res.on("data", (chunk: Buffer) => parts.push(chunk.toString("utf8")));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            json: JSON.parse(parts.join("")) as Record<string, unknown>,
          });
        });
      },
    );
    req.on("error", reject);
    for (const chunk of chunks) req.write(chunk);
    req.end();
  });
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

  it("refuses params with ad-hoc sql instead of ignoring them", () => {
    const root = makeProject();
    projectRoot = root;
    bootInProcess(root);

    const sql = "SELECT file_path, name, kind FROM symbols";
    const result = handleDecisionSurface(
      { sql, params: { symbol_name: "entry" } },
      root,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(400);
      expect(result.error).toContain("params");
    }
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
    // Same verdicts as the CLI; only the source spelling differs.
    expect(toolReport.citations).toEqual(
      (cliReport.citations as Array<Record<string, unknown>>).map((c) => ({
        ...c,
        sources: ["cite"],
      })),
    );
    expect(
      (cliReport.citations as Array<{ sources: string[] }>)[0]!.sources,
    ).toEqual(["--cite"]);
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

  it("reports a broken id in text as unknown (malformed)", () => {
    const root = makeProject();
    projectRoot = root;
    const surfacePath = join(root, "surface.json");
    const surface = cliSurface(root, surfacePath);
    const signalId = surface.rows[0]!.signal_id;
    const broken = "sig_0000000000000000";

    bootInProcess(root);
    const result = handleVerify({
      surface,
      text: `Good: ${signalId}. Broken: ${broken}.`,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const report = stripFreshness(result.payload) as {
      ok: boolean;
      counts: Record<string, number>;
      citations: Array<Record<string, unknown>>;
    };
    expect(report.ok).toBe(false);
    expect(report.counts).toEqual({
      total: 2,
      valid: 1,
      stale: 0,
      unknown: 1,
    });
    expect(report.citations[1]).toEqual({
      signal_id: broken,
      status: "unknown",
      reason: "malformed",
      sources: ["text"],
    });
  });

  it("reports text with only a broken id as a result, not an error", () => {
    const root = makeProject();
    projectRoot = root;
    const surfacePath = join(root, "surface.json");
    const surface = cliSurface(root, surfacePath);

    bootInProcess(root);
    const result = handleVerify({
      surface,
      text: "Broken: sig_0000000000000000.",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const report = stripFreshness(result.payload) as {
      ok: boolean;
      counts: Record<string, number>;
      citations: Array<Record<string, unknown>>;
    };
    expect(report.ok).toBe(false);
    expect(report.counts).toEqual({
      total: 1,
      valid: 0,
      stale: 0,
      unknown: 1,
    });
    expect(report.citations[0]).toMatchObject({
      signal_id: "sig_0000000000000000",
      status: "unknown",
      reason: "malformed",
    });
  });

  it("ignores ordinary words dressed as ids in text", () => {
    const root = makeProject();
    projectRoot = root;
    const surfacePath = join(root, "surface.json");
    const surface = cliSurface(root, surfacePath);

    bootInProcess(root);
    const result = handleVerify({
      surface,
      text: "sig_made_up sig_handler sig_ign my_sig_00000000 sig_",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe(
        "codemap verify: no citation tokens found. Pass `cite`, or cite findings in `text` with their `sig_` id.",
      );
    }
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
    // Same verdicts as the CLI; only the source spelling differs.
    expect(toolReport.citations).toEqual(
      (cliReport.citations as Array<Record<string, unknown>>).map((c) => ({
        ...c,
        sources: ["cite"],
      })),
    );
    expect(
      (cliReport.citations as Array<{ sources: string[] }>)[0]!.sources,
    ).toEqual(["--cite"]);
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
    // Same verdicts as the CLI; only the source spelling differs.
    expect(toolReport.citations).toEqual(
      (cliReport.citations as Array<Record<string, unknown>>).map((c) => ({
        ...c,
        sources: ["cite"],
      })),
    );
    expect(
      (cliReport.citations as Array<{ sources: string[] }>)[0]!.sources,
    ).toEqual(["--cite"]);
  });

  it("rejects bad input with the tool's messages (cite/text, not CLI flags)", () => {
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
        "codemap verify: nothing to check. Pass `cite` and/or `text` to check.",
      );
      expect(none.error).not.toContain("--cite");
      expect(none.error).not.toContain("--doc");
    }

    const badId = handleVerify({ surface, cite: ["not-a-signal-id"] });
    expect(badId.ok).toBe(false);
    if (!badId.ok) {
      expect(badId.error).toBe(
        'codemap verify: cite "not-a-signal-id" is not a signal_id. Cite the `sig_` id exactly as the surface records it.',
      );
      expect(badId.error).not.toContain("--cite");
    }

    const noTokens = handleVerify({ surface, text: "no citations in here" });
    expect(noTokens.ok).toBe(false);
    if (!noTokens.ok) {
      expect(noTokens.error).toBe(
        "codemap verify: no citation tokens found. Pass `cite`, or cite findings in `text` with their `sig_` id.",
      );
      expect(noTokens.error).not.toContain("--cite");
      expect(noTokens.error).not.toContain("--doc");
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

  it("records cite input with the tool source name `cite`, not the CLI flag", () => {
    const root = makeProject();
    projectRoot = root;
    const surfacePath = join(root, "surface.json");
    const surface = cliSurface(root, surfacePath);
    const signalId = surface.rows[0]!.signal_id;

    bootInProcess(root);
    const result = handleVerify({ surface, cite: [signalId] });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const report = result.payload as {
      citations: Array<{ sources: string[] }>;
    };
    expect(report.citations[0]!.sources).toEqual(["cite"]);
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

  it("rejects malformed inline surfaces as a client error, never a server error", () => {
    const root = makeProject();
    projectRoot = root;
    const surfacePath = join(root, "surface.json");
    const surface = cliSurface(root, surfacePath);
    const signalId = surface.rows[0]!.signal_id;

    bootInProcess(root);

    const row = surface.rows[0]!;
    const cases: [string, Record<string, unknown>][] = [
      ["rows: [null]", { ...surface, rows: [null] }],
      ["version object", { ...surface, version: { toString: null } }],
      [
        "schema_version object",
        {
          ...surface,
          index: { ...surface.index, schema_version: { toString: null } },
        },
      ],
      ["rows: [1]", { ...surface, rows: [1] }],
      [
        "row without a string signal_id",
        { ...surface, rows: [{ ...row, signal_id: 123 }] },
      ],
      [
        "non-string recipe.id",
        { ...surface, recipe: { ...surface.recipe, id: 123 } },
      ],
      [
        "non-string recipe.sql",
        { ...surface, recipe: { ...surface.recipe, sql: 123 } },
      ],
      ["bad param_order", { ...surface, param_order: "symbol_name" }],
      [
        "bad identity",
        { ...surface, recipe: { ...surface.recipe, identity: 123 } },
      ],
      ["bad params", { ...surface, params: [] }],
    ];
    for (const [label, tampered] of cases) {
      const result = handleVerify({
        surface: tampered as unknown as DecisionSurfaceDocument,
        cite: [signalId],
      });
      expect(result.ok, label).toBe(false);
      if (!result.ok) {
        expect(result.status, label).toBe(400);
        expect(result.error, label).toMatch(/^codemap( verify)?: /);
        expect(result.error, label).not.toContain("Cannot read");
      }
    }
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

  it("refuses sql with params over the wire instead of ignoring them", async () => {
    const root = makeProject();
    projectRoot = root;
    bootInProcess(root);
    const db = openDb();
    createTables(db);
    markFullCoverage(db);
    closeDb(db);

    const { client, server } = await makeMcpClient(root);
    mcpServer = server;
    const mcp = await callMcp(client, "decision_surface", {
      sql: "SELECT file_path, name, kind FROM symbols",
      params: { symbol_name: "entry" },
    });
    expect(mcp.isError).toBe(true);
    expect(String(mcp.payload["error"])).toContain("params");

    httpHandle = await startHttpServer(root);
    const http = await postHttpTool(httpHandle.port, "decision_surface", {
      sql: "SELECT file_path, name, kind FROM symbols",
      params: { symbol_name: "entry" },
    });
    expect(http.status).toBe(400);
    expect(String(http.json["error"])).toContain("params");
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
    // Same verdicts as the CLI report; only the source spelling differs.
    const cliCitations: Array<Record<string, unknown>> = cliReport.citations;
    const toolCitations = cliCitations.map((c) => ({
      ...c,
      sources: ["cite"],
    }));
    expect(mcpReport.citations).toEqual(toolCitations);
    expect((cliCitations[0] as { sources: string[] }).sources).toEqual([
      "--cite",
    ]);

    httpHandle = await startHttpServer(root);
    const http = await postHttpTool(httpHandle.port, "verify", {
      surface,
      cite: [signalId],
    });
    expect(http.status).toBe(200);
    const httpReport = stripFreshness(http.json);
    expect(httpReport.counts).toEqual(cliReport.counts);
    expect(httpReport.citations).toEqual(toolCitations);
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

  it("reports a broken id in text as unknown (malformed) over MCP and HTTP", async () => {
    const root = makeProject();
    projectRoot = root;
    const surfacePath = join(root, "surface.json");
    const surface = cliSurface(root, surfacePath);
    const broken = "sig_0000000000000000";

    bootInProcess(root);
    const { client, server } = await makeMcpClient(root);
    mcpServer = server;
    const mcp = await callMcp(client, "verify", {
      surface,
      text: `Broken: ${broken}.`,
    });
    expect(mcp.isError).toBe(false);
    expect(
      (mcp.payload["citations"] as Array<Record<string, unknown>>)[0],
    ).toMatchObject({
      signal_id: broken,
      status: "unknown",
      reason: "malformed",
    });

    httpHandle = await startHttpServer(root);
    const http = await postHttpTool(httpHandle.port, "verify", {
      surface,
      text: `Broken: ${broken}.`,
    });
    expect(http.status).toBe(200);
    expect(
      (http.json["citations"] as Array<Record<string, unknown>>)[0],
    ).toMatchObject({
      signal_id: broken,
      status: "unknown",
      reason: "malformed",
    });
  });

  it("rejects malformed inline surfaces over MCP and HTTP as client errors", async () => {
    const root = makeProject();
    projectRoot = root;
    const surfacePath = join(root, "surface.json");
    const surface = cliSurface(root, surfacePath);
    const signalId = surface.rows[0]!.signal_id;

    bootInProcess(root);
    const { client, server } = await makeMcpClient(root);
    mcpServer = server;
    httpHandle = await startHttpServer(root);

    const row = surface.rows[0]!;
    const cases: [string, Record<string, unknown>][] = [
      ["rows: [null]", { ...surface, rows: [null] }],
      ["version object", { ...surface, version: { toString: null } }],
      [
        "schema_version object",
        {
          ...surface,
          index: { ...surface.index, schema_version: { toString: null } },
        },
      ],
      ["rows: [1]", { ...surface, rows: [1] }],
      [
        "row without a string signal_id",
        { ...surface, rows: [{ ...row, signal_id: 123 }] },
      ],
      [
        "non-string recipe.id",
        { ...surface, recipe: { ...surface.recipe, id: 123 } },
      ],
      [
        "non-string recipe.sql",
        { ...surface, recipe: { ...surface.recipe, sql: 123 } },
      ],
      ["bad param_order", { ...surface, param_order: "symbol_name" }],
      [
        "bad identity",
        { ...surface, recipe: { ...surface.recipe, identity: 123 } },
      ],
      ["bad params", { ...surface, params: [] }],
    ];
    for (const [label, tampered] of cases) {
      const mcp = await callMcp(client, "verify", {
        surface: tampered,
        cite: [signalId],
      });
      expect(mcp.isError, label).toBe(true);
      expect(String(mcp.payload["error"]), label).toMatch(
        /^codemap( verify)?: /,
      );
      expect(String(mcp.payload["error"]), label).not.toContain("Cannot read");

      const http = await postHttpTool(httpHandle.port, "verify", {
        surface: tampered,
        cite: [signalId],
      });
      expect(http.status, label).toBe(400);
      expect(String(http.json["error"]), label).toMatch(/^codemap( verify)?: /);
    }
  });

  it("names cite/text in errors over MCP and HTTP, not CLI flags", async () => {
    const root = makeProject();
    projectRoot = root;
    const surfacePath = join(root, "surface.json");
    const surface = cliSurface(root, surfacePath);

    bootInProcess(root);
    const { client, server } = await makeMcpClient(root);
    mcpServer = server;
    httpHandle = await startHttpServer(root);

    const mcpNone = await callMcp(client, "verify", { surface });
    expect(mcpNone.isError).toBe(true);
    const mcpNoneError = String(mcpNone.payload["error"]);
    expect(mcpNoneError).toContain("`cite`");
    expect(mcpNoneError).toContain("`text`");
    expect(mcpNoneError).not.toContain("--cite");
    expect(mcpNoneError).not.toContain("--doc");
    expect(mcpNoneError).not.toContain("<signal_id>");
    expect(mcpNoneError).not.toContain("<path>");

    const httpNone = await postHttpTool(httpHandle.port, "verify", {
      surface,
    });
    expect(httpNone.status).toBe(400);
    const httpNoneError = String(httpNone.json["error"]);
    expect(httpNoneError).toContain("`cite`");
    expect(httpNoneError).toContain("`text`");
    expect(httpNoneError).not.toContain("--cite");
    expect(httpNoneError).not.toContain("--doc");

    const mcpBadId = await callMcp(client, "verify", {
      surface,
      cite: ["not-a-signal-id"],
    });
    expect(mcpBadId.isError).toBe(true);
    expect(String(mcpBadId.payload["error"])).toContain(
      'cite "not-a-signal-id"',
    );
    expect(String(mcpBadId.payload["error"])).not.toContain("--cite");
  });

  it("records cite with the `cite` source over MCP and HTTP, not `--cite`", async () => {
    const root = makeProject();
    projectRoot = root;
    const surfacePath = join(root, "surface.json");
    const surface = cliSurface(root, surfacePath);
    const signalId = surface.rows[0]!.signal_id;

    bootInProcess(root);
    const { client, server } = await makeMcpClient(root);
    mcpServer = server;
    const mcp = await callMcp(client, "verify", { surface, cite: [signalId] });
    expect(mcp.isError).toBe(false);
    expect(
      (mcp.payload["citations"] as Array<{ sources: string[] }>)[0]!.sources,
    ).toEqual(["cite"]);

    httpHandle = await startHttpServer(root);
    const http = await postHttpTool(httpHandle.port, "verify", {
      surface,
      cite: [signalId],
    });
    expect(http.status).toBe(200);
    expect(
      (http.json["citations"] as Array<{ sources: string[] }>)[0]!.sources,
    ).toEqual(["cite"]);
  });
});

describe("HTTP body limits", () => {
  it("round-trips a 5000-row surface through verify over HTTP", async () => {
    const root = makeProject();
    projectRoot = root;
    cliSurface(root, join(root, "surface.json"));

    bootInProcess(root);
    httpHandle = await startHttpServer(root);
    const sql =
      "WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < 5000) " +
      "SELECT 'virtual-' || n || '.ts' AS file_path, 'sym' || n AS name, 'function' AS kind FROM c";
    const made = await postHttpTool(httpHandle.port, "decision_surface", {
      sql,
    });
    expect(made.status).toBe(200);
    const surface = made.json as unknown as DecisionSurfaceDocument;
    expect(surface.rows.length).toBe(5000);
    // The fixture must actually clear the 1 MiB default cap, or the test
    // proves nothing about the larger verify limit.
    expect(JSON.stringify(surface).length).toBeGreaterThan(1024 * 1024);

    const signalId = surface.rows[0]!.signal_id;
    const http = await postHttpTool(httpHandle.port, "verify", {
      surface,
      cite: [signalId],
    });
    expect(http.status).toBe(200);
    expect(
      (http.json["citations"] as Array<{ status: string }>)[0]!.status,
    ).toBe("valid");
  });

  it("refuses a verify body over 16 MiB with a 400", async () => {
    const root = makeProject();
    projectRoot = root;
    cliSurface(root, join(root, "surface.json"));

    bootInProcess(root);
    httpHandle = await startHttpServer(root);
    const pad = "x".repeat(16 * 1024 * 1024 + 1);
    const http = await postHttpToolRaw(
      httpHandle.port,
      "verify",
      `{"surface":{},"text":"${pad}"}`,
    );
    expect(http.status).toBe(400);
    expect(String(http.json["error"])).toContain("exceeds");
  });

  it("still refuses a 1 MiB + 1 byte body for other tools", async () => {
    const root = makeProject();
    projectRoot = root;
    cliSurface(root, join(root, "surface.json"));

    bootInProcess(root);
    httpHandle = await startHttpServer(root);
    const pad = "x".repeat(1024 * 1024);
    const body = `{"sql":"${pad}"}`;
    expect(body.length).toBeGreaterThan(1024 * 1024);
    const http = await postHttpToolRaw(
      httpHandle.port,
      "decision_surface",
      body,
    );
    expect(http.status).toBe(400);
    expect(String(http.json["error"])).toContain("exceeds");
  });

  it("enforces both limits on chunked bodies without a content length", async () => {
    const root = makeProject();
    projectRoot = root;
    const surfacePath = join(root, "surface.json");
    const surface = cliSurface(root, surfacePath);
    const signalId = surface.rows[0]!.signal_id;

    bootInProcess(root);
    httpHandle = await startHttpServer(root);

    // A small chunked body still parses on both tools.
    const small = JSON.stringify({ recipe: "entry" });
    const ok = await postHttpChunked(httpHandle.port, "decision_surface", [
      small.slice(0, 5),
      small.slice(5),
    ]);
    expect(ok.status).toBe(200);

    // Chunked verify over 16 MiB is refused, not buffered whole first.
    const verifyPad = "x".repeat(16 * 1024 * 1024 + 1);
    const overVerify = await postHttpChunked(httpHandle.port, "verify", [
      '{"surface":{},"text":"',
      verifyPad,
      '"}',
    ]);
    expect(overVerify.status).toBe(400);
    expect(String(overVerify.json["error"])).toContain("exceeds");

    // Chunked other-tool body past 1 MiB is refused the same way.
    const overOther = await postHttpChunked(httpHandle.port, "query", [
      '{"sql":"',
      "x".repeat(1024 * 1024),
      '"}',
    ]);
    expect(overOther.status).toBe(400);
    expect(String(overOther.json["error"])).toContain("exceeds");

    // And a chunked verify body with a real surface still checks.
    const verifyBody = JSON.stringify({ surface, cite: [signalId] });
    const checked = await postHttpChunked(httpHandle.port, "verify", [
      verifyBody.slice(0, 20),
      verifyBody.slice(20),
    ]);
    expect(checked.status).toBe(200);
    expect(
      (checked.json["citations"] as Array<{ status: string }>)[0]!.status,
    ).toBe("valid");
  });
});

describe("decision_surface -> verify on a cold index", () => {
  it("answers valid through the MCP handlers with auto-index on", async () => {
    const root = makeProject();
    projectRoot = root;
    writeFileSync(
      join(root, "src", "entry.ts"),
      "export function entry() { return 1; }\nentry();\n",
    );
    // No CLI seed: no index exists, and nothing indexes the project before
    // the first tool call — auto-index must build what the calls need.
    initCodemap(resolveCodemapConfig(root, undefined));
    configureResolver(getProjectRoot(), getTsconfigPath());
    _resetRecipesCacheForTests();

    const { client, server } = await makeMcpClient(root);
    mcpServer = server;
    const made = await callMcp(client, "decision_surface", {
      recipe: "find-references",
      params: { name: "entry" },
    });
    expect(made.isError).toBe(false);
    const surface = stripFreshness(made.payload);
    const rows = (surface as unknown as DecisionSurfaceDocument).rows;
    expect(rows.length).toBeGreaterThan(0);
    const signalId = rows[0]!.signal_id;

    const checked = await callMcp(client, "verify", {
      surface: made.payload,
      cite: [signalId],
    });
    expect(checked.isError).toBe(false);
    expect(
      (checked.payload["citations"] as Array<{ status: string }>)[0]!.status,
    ).toBe("valid");
  });
});

describe("gate signal ids — MCP", () => {
  it("verifies an id taken from the MCP gate tool against the MCP decision_surface", async () => {
    const root = makeProject();
    projectRoot = root;
    const indexed = cliRun(root, "--full");
    expect(indexed.exitCode, indexed.stderr).toBe(0);

    initCodemap(
      resolveCodemapConfig(root, {
        autoIndex: false,
        gates: [
          { name: "entry gate", recipe: "entry", level: "error", max: 0 },
        ],
      }),
    );
    _resetRecipesCacheForTests();
    const { client, server } = await makeMcpClient(root);
    mcpServer = server;

    const gate = await callMcp(client, "gate", {});
    expect(gate.isError).toBe(false);
    const envelope = gate.payload as unknown as {
      gates: {
        name: string;
        rows: { signal_id: string; evidence_hash: string }[];
      }[];
    };
    const gateId = envelope.gates[0]!.rows[0]!.signal_id;
    const gateHash = envelope.gates[0]!.rows[0]!.evidence_hash;
    expect(gateId).toMatch(/^sig_[0-9a-f]{32}$/);
    expect(gateHash).toMatch(/^[0-9a-f]{64}$/);

    const surf = await callMcp(client, "decision_surface", { recipe: "entry" });
    expect(surf.isError).toBe(false);
    const surfDoc = stripFreshness(
      surf.payload,
    ) as unknown as DecisionSurfaceDocument;
    expect(surfDoc.rows[0]!.signal_id).toBe(gateId);
    expect(surfDoc.rows[0]!.evidence_hash).toBe(gateHash);

    const checked = await callMcp(client, "verify", {
      surface: surf.payload,
      cite: [gateId],
    });
    expect(checked.isError).toBe(false);
    expect(
      (checked.payload["citations"] as Array<{ status: string }>)[0]!.status,
    ).toBe("valid");

    const invented = `sig_${"f".repeat(32)}`;
    const unknown = await callMcp(client, "verify", {
      surface: surf.payload,
      cite: [invented],
    });
    expect(unknown.isError).toBe(false);
    expect(
      (unknown.payload["citations"] as Array<{ status: string }>)[0]!.status,
    ).toBe("unknown");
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
