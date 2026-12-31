import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { createCodemap } from "../api";
import { fixtureGitEnv, scrubInheritedGitEnv } from "../test-helpers/git-env";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";
import { handleRequest } from "./http-server";
import { createMcpServer } from "./mcp-server";

installCodemapTestTeardown();

let root: string | undefined;
let httpServer: Server | undefined;

beforeAll(() => {
  scrubInheritedGitEnv();
});

afterEach(async () => {
  if (httpServer !== undefined) {
    await new Promise<void>((resolve) => httpServer!.close(() => resolve()));
    httpServer = undefined;
  }
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

const GATE_CONFIG = {
  gates: [
    {
      name: "bad symbols",
      sql: "SELECT name FROM symbols WHERE name = 'bad'",
      level: "error",
      max: 0,
      scope: "all",
    },
  ],
};

function writeGateConfig(repo: string, autoIndex: boolean): void {
  writeFileSync(
    join(repo, ".codemap", "config.json"),
    JSON.stringify({ autoIndex, ...GATE_CONFIG }),
  );
}

function makeRepo(source: string, config: object = GATE_CONFIG): string {
  root = realpathSync(mkdtempSync(join(tmpdir(), "codemap-gate-transport-")));
  mkdirSync(join(root, ".codemap"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, ".gitignore"), ".codemap/\n");
  writeFileSync(join(root, ".codemap", "config.json"), JSON.stringify(config));
  writeFileSync(join(root, "src", "app.ts"), source);
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Gate Fresh Test",
        "-c",
        "user.email=gate-fresh@example.com",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd: root, env: fixtureGitEnv(), encoding: "utf8" },
    );
  git("init", "-q");
  git("add", ".gitignore", "src/app.ts");
  git("add", "-f", ".codemap/config.json");
  git("commit", "-q", "-m", "base");
  return root;
}

function mcpText(result: unknown): string[] {
  return (result as { content: Array<{ text: string }> }).content.map(
    (block) => block.text,
  );
}

async function postGate(
  port: number,
  args: { base?: string } = {},
): Promise<{
  status: number;
  json: any;
  headers: Headers;
}> {
  const response = await fetch(`http://127.0.0.1:${port}/tool/gate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(args),
  });
  return {
    status: response.status,
    json: await response.json(),
    headers: response.headers,
  };
}

async function startHttp(repo: string): Promise<number> {
  const server = createServer((req, res) => {
    void handleRequest(req, res, {
      version: "0.0.0-test",
      root: repo,
      host: "127.0.0.1",
      port: 0,
      token: undefined,
    });
  });
  httpServer = server;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (typeof address !== "object" || address === null) {
    throw new Error("expected address info");
  }
  return address.port;
}

describe("gate transports refresh like query", () => {
  it("MCP and HTTP gate build, refresh, and report auto-indexing", async () => {
    const repo = makeRepo("export function good() {}\n");
    await createCodemap({ root: repo });

    const server = createMcpServer({ version: "0.0.0-test", root: repo });
    const client = new Client({ name: "gate-fresh", version: "0.0.0" });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);
    try {
      const first = await client.callTool({ name: "gate", arguments: {} });
      const firstBlocks = mcpText(first);
      expect(JSON.parse(firstBlocks[0]!).status).toBe("pass");
      expect(firstBlocks[1]).toStartWith("@codemap/index_freshness\n");
      expect(JSON.parse(firstBlocks[1]!.split("\n")[1]!)).toMatchObject({
        auto_indexed: { mode: "full", files: expect.any(Number) },
      });

      writeFileSync(
        join(repo, "src", "app.ts"),
        "export function good() {}\nexport function bad() {}\n",
      );
      const second = await client.callTool({ name: "gate", arguments: {} });
      const secondBlocks = mcpText(second);
      expect(JSON.parse(secondBlocks[0]!).status).toBe("fail");
      expect(JSON.parse(secondBlocks[1]!.split("\n")[1]!)).toMatchObject({
        auto_indexed: { mode: "incremental", files: 1 },
      });
    } finally {
      await client.close();
      await server.close();
    }

    writeFileSync(join(repo, "src", "app.ts"), "export function good() {}\n");
    const port = await startHttp(repo);
    const http = await postGate(port);
    expect(http.status).toBe(200);
    expect(http.json).toMatchObject({
      status: "pass",
      index_freshness: { auto_indexed: { mode: "incremental", files: 1 } },
    });
    expect(http.headers.get("X-Codemap-Auto-Indexed")).toMatch(
      /^\{"mode":"incremental","files":1,/,
    );
  }, 120_000);

  it("API gate refreshes a stale index and exposes freshness on opt-out", async () => {
    const repo = makeRepo("export function good() {}\n");
    const codemap = await createCodemap({ root: repo });
    expect((await codemap.gate()).status).toBe("pass");

    writeFileSync(
      join(repo, "src", "app.ts"),
      "export function good() {}\nexport function bad() {}\n",
    );
    const stale = await codemap.gate({ noAutoIndex: true });
    expect(stale.status).toBe("pass");
    expect(stale.index_freshness?.warning).toContain("unindexed change");

    const refreshed = await codemap.gate();
    expect(refreshed.status).toBe("fail");
    expect(refreshed.index_freshness?.auto_indexed).toBeDefined();
  }, 120_000);

  it("MCP, HTTP, and API gate respect autoIndex: false and warn on an old index", async () => {
    const repo = makeRepo("export function good() {}\n");
    writeGateConfig(repo, false);
    const codemap = await createCodemap({ root: repo });
    await codemap.index();
    writeFileSync(
      join(repo, "src", "app.ts"),
      "export function good() {}\nexport function bad() {}\n",
    );

    const apiResult = await codemap.gate();
    expect(apiResult.status).toBe("pass");
    expect(apiResult.index_freshness?.warning).toContain("unindexed change");

    const server = createMcpServer({ version: "0.0.0-test", root: repo });
    const client = new Client({ name: "gate-fresh-opt-out", version: "0.0.0" });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);
    try {
      const mcp = await client.callTool({ name: "gate", arguments: {} });
      const blocks = mcpText(mcp);
      expect(JSON.parse(blocks[0]!).status).toBe("pass");
      expect(blocks[1]).toStartWith("@codemap/index_freshness\n");
      expect(JSON.parse(blocks[1]!.split("\n")[1]!).warning).toContain(
        "unindexed change",
      );
    } finally {
      await client.close();
      await server.close();
    }

    const port = await startHttp(repo);
    const http = await postGate(port);
    expect(http.status).toBe(200);
    expect(http.json.status).toBe("pass");
    expect(http.json.index_freshness.warning).toContain("unindexed change");
    expect(http.headers.get("X-Codemap-Auto-Indexed")).toBeNull();
  }, 120_000);

  it("MCP, HTTP, and API gate refuse a missing index when autoIndex: false", async () => {
    const repo = makeRepo("export function good() {}\n");
    writeGateConfig(repo, false);
    const codemap = await createCodemap({ root: repo });

    const apiError = await codemap.gate().catch((err: Error) => err);
    expect(String(apiError)).toContain("codemap gate: no index");
    expect(String(apiError)).toContain("autoIndex");
    expect(String(apiError)).toContain("codemap --full");

    const server = createMcpServer({ version: "0.0.0-test", root: repo });
    const client = new Client({ name: "gate-fresh-missing", version: "0.0.0" });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);
    try {
      const mcp = (await client.callTool({
        name: "gate",
        arguments: {},
      })) as { isError?: boolean; content: Array<{ text: string }> };
      expect(mcp.isError).toBe(true);
      const error = JSON.parse(mcp.content[0]!.text).error as string;
      expect(error).toContain("codemap gate: no index");
      expect(error).toContain("autoIndex");
    } finally {
      await client.close();
      await server.close();
    }

    const port = await startHttp(repo);
    const http = await postGate(port);
    expect(http.status).toBe(400);
    expect(http.json.error).toContain("codemap gate: no index");
    expect(http.json.error).toContain("autoIndex");
    expect(existsSync(join(repo, ".codemap", "index.db"))).toBe(false);
  }, 120_000);

  it("MCP gate returns an error and no verdict when the refresh fails", async () => {
    const repo = makeRepo("export function good() {}\n");
    await createCodemap({ root: repo });
    writeFileSync(join(repo, ".codemap", "index.db"), "not a sqlite file");

    const server = createMcpServer({ version: "0.0.0-test", root: repo });
    const client = new Client({ name: "gate-fresh-fail", version: "0.0.0" });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);
    try {
      const mcp = (await client.callTool({
        name: "gate",
        arguments: {},
      })) as { isError?: boolean; content: Array<{ text: string }> };
      expect(mcp.isError).toBe(true);
      const payload = JSON.parse(mcp.content[0]!.text) as {
        error?: string;
        status?: string;
      };
      expect(payload.error).toMatch(/database|sqlite|malformed/i);
      expect(payload.status).toBeUndefined();
    } finally {
      await client.close();
      await server.close();
    }
  }, 120_000);

  it("MCP, HTTP, and API gate omit freshness when the index is current", async () => {
    const repo = makeRepo("export function good() {}\n");
    const codemap = await createCodemap({ root: repo });
    const first = await codemap.gate();
    expect(first.status).toBe("pass");
    expect(first.index_freshness?.auto_indexed).toBeDefined();

    const fresh = await codemap.gate();
    expect(fresh.index_freshness).toBeUndefined();

    const server = createMcpServer({ version: "0.0.0-test", root: repo });
    const client = new Client({ name: "gate-fresh-current", version: "0.0.0" });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);
    try {
      const mcp = await client.callTool({ name: "gate", arguments: {} });
      expect(mcpText(mcp)).toHaveLength(1);
    } finally {
      await client.close();
      await server.close();
    }

    const port = await startHttp(repo);
    const http = await postGate(port);
    expect(http.status).toBe(200);
    expect(http.json.index_freshness).toBeUndefined();
    expect(http.headers.get("X-Codemap-Auto-Indexed")).toBeNull();
  }, 120_000);
});

describe("gate transports take their limits from the base", () => {
  async function callEach(repo: string) {
    const codemap = await createCodemap({ root: repo });
    const api = await codemap.gate({ base: "HEAD" }).then(
      (verdict) => verdict as unknown,
      (error: Error) => ({ error: error.message }),
    );
    const server = createMcpServer({ version: "0.0.0-test", root: repo });
    const client = new Client({ name: "gate-base", version: "0.0.0" });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);
    try {
      const mcp = await client.callTool({
        name: "gate",
        arguments: { base: "HEAD" },
      });
      const http = await postGate(await startHttp(repo), { base: "HEAD" });
      return { api, mcp: JSON.parse(mcpText(mcp)[0]!), http };
    } finally {
      await client.close();
      await server.close();
    }
  }

  const raised = {
    gates: [{ ...GATE_CONFIG.gates[0], max: 5 }],
    skipBundledFiles: true,
    clones: { enabled: false },
  };

  it("MCP, HTTP, and API name the count, the limit and its change", async () => {
    const repo = makeRepo("export function bad() {}\n");
    writeFileSync(
      join(repo, ".codemap", "config.json"),
      JSON.stringify(raised),
    );

    const { api, mcp, http } = await callEach(repo);
    const verdict = {
      status: "fail",
      changes: {
        gates: [
          {
            name: "bad symbols",
            change: "changed",
            settings: [{ setting: "max", from: 0, to: 5 }],
          },
        ],
        settings: [],
      },
      gates: [{ count: 1, max: 0 }],
    };
    expect(api).toMatchObject(verdict);
    expect(mcp).toMatchObject(verdict);
    expect(http).toMatchObject({ status: 200, json: verdict });
  }, 120_000);

  it("MCP, HTTP, and API count all rows, and say when a limit cuts them", async () => {
    const recipe = { recipe: "unimported-exports", level: "note" };
    const params = { include_uncertain: true };
    const gates = [
      { ...recipe, name: "all", params },
      { ...recipe, name: "cut", params: { ...params, row_limit: 60 } },
    ];
    const source = Array.from(
      { length: 80 },
      (_, i) => `export const value${i} = ${i};\n`,
    );
    const repo = makeRepo(source.join(""), { gates });

    const { api, mcp, http } = await callEach(repo);
    const verdict = {
      gates: [
        { count: 80 },
        {
          count: 60,
          warnings: [expect.stringContaining("shows 60 of 80 rows")],
        },
      ],
    };
    expect(api).toMatchObject(verdict);
    expect(mcp).toMatchObject(verdict);
    expect(http).toMatchObject({ status: 200, json: verdict });
  }, 120_000);

  it("MCP, HTTP, and API refuse an index with other settings than the base", async () => {
    const repo = makeRepo("export function bad() {}\n");
    writeFileSync(
      join(repo, ".codemap", "config.json"),
      JSON.stringify({ ...GATE_CONFIG, excludeDirNames: ["src"] }),
    );

    const { api, mcp, http } = await callEach(repo);
    const refusal = {
      error:
        "codemap gate: this index is built with other settings than the merge base has (excludeDirNames). Run `codemap gate --base HEAD` on the command line; it uses the settings of the merge base.",
    };
    expect(api).toEqual(refusal);
    expect(mcp).toEqual(refusal);
    expect(http).toMatchObject({ status: 400, json: refusal });
  }, 120_000);
});
