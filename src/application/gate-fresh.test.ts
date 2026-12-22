import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import {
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
import { fixtureGitEnv } from "../test-helpers/git-env";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";
import { handleRequest } from "./http-server";
import { createMcpServer } from "./mcp-server";

installCodemapTestTeardown();

let root: string | undefined;
let httpServer: Server | undefined;

beforeAll(() => {
  // Keeps the real Git fixture commits isolated from caller-local Git env.
  fixtureGitEnv();
});

afterEach(async () => {
  if (httpServer !== undefined) {
    await new Promise<void>((resolve) => httpServer!.close(() => resolve()));
    httpServer = undefined;
  }
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

function makeRepo(source: string): string {
  root = realpathSync(mkdtempSync(join(tmpdir(), "codemap-gate-transport-")));
  mkdirSync(join(root, ".codemap"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, ".gitignore"), ".codemap/\n");
  writeFileSync(
    join(root, ".codemap", "config.json"),
    JSON.stringify({
      gates: [
        {
          name: "bad symbols",
          sql: "SELECT name FROM symbols WHERE name = 'bad'",
          level: "error",
          max: 0,
          scope: "all",
        },
      ],
    }),
  );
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

async function postGate(port: number): Promise<{
  status: number;
  json: any;
  headers: Headers;
}> {
  const response = await fetch(`http://127.0.0.1:${port}/tool/gate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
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

  it("API gate refreshes a stale index", async () => {
    const repo = makeRepo("export function good() {}\n");
    const codemap = await createCodemap({ root: repo });
    expect((await codemap.gate()).status).toBe("pass");

    writeFileSync(
      join(repo, "src", "app.ts"),
      "export function good() {}\nexport function bad() {}\n",
    );
    expect((await codemap.gate()).status).toBe("fail");
  }, 120_000);
});
