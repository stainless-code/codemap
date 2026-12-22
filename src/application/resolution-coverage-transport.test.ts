import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { createCodemap } from "../api";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";
import { handleRequest } from "./http-server";
import { createMcpServer } from "./mcp-server";

installCodemapTestTeardown();

const fixtures = join(import.meta.dir, "../../fixtures/golden/resolution");
const tempDirs: string[] = [];
const servers: Server[] = [];

afterAll(() => {
  for (const server of servers.splice(0)) server.close();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function indexedFixture(name: string): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), `codemap-transport-${name}-`));
  tempDirs.push(dir);
  cpSync(join(fixtures, name), dir, { recursive: true });
  const cm = await createCodemap({ root: dir });
  await cm.index({ mode: "full", quiet: true });
  return dir;
}

async function makeMcpClient(root: string) {
  await createCodemap({ root });
  const server = createMcpServer({ version: "0.0.0-test", root });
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

function textBlocks(result: unknown): string[] {
  const r = result as { content?: Array<{ text?: string }> };
  return (r.content ?? []).map((block) => block.text ?? "");
}

let httpRoot = "";

async function startHttpServer(root: string): Promise<number> {
  httpRoot = root;
  await createCodemap({ root });
  const server = createServer((req, res) => {
    void handleRequest(req, res, {
      version: "0.0.0-test",
      root,
      host: "127.0.0.1",
      port: 0,
      token: undefined,
    }).catch((err: unknown) => {
      res.statusCode = 500;
      res.end(
        JSON.stringify({
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (typeof addr !== "object" || addr === null) {
    throw new Error("expected AddressInfo");
  }
  return addr.port;
}

async function postTool(
  port: number,
  name: string,
  body: unknown,
): Promise<{ json: any; headers: Headers; status: number }> {
  await createCodemap({ root: httpRoot });
  const r = await fetch(`http://127.0.0.1:${port}/tool/${name}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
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

describe("MCP resolution coverage — unresolvable fixture", () => {
  let root = "";
  beforeAll(async () => {
    root = await indexedFixture("unresolvable-imports");
  }, 60_000);

  it("context carries coverage in the envelope and freshness", async () => {
    const { client, server } = await makeMcpClient(root);
    try {
      const payload = readJson(
        await client.callTool({ name: "context", arguments: {} }),
      );
      expect(payload.resolution_coverage).toMatchObject({
        resolved: 2,
        external: 2,
        unresolved: 10,
        unresolved_ratio: 0.833,
      });
      expect(payload.index_freshness.resolution_coverage).toEqual(
        payload.resolution_coverage,
      );
    } finally {
      await server.close();
    }
  }, 60_000);

  it("array tool freshness blocks carry the coverage counts", async () => {
    const { client, server } = await makeMcpClient(root);
    try {
      const blocks = textBlocks(
        await client.callTool({
          name: "query",
          arguments: { sql: "SELECT COUNT(*) AS n FROM imports" },
        }),
      );
      expect(blocks).toHaveLength(2);
      expect(blocks[1]).toStartWith("@codemap/index_freshness\n");
      const freshness = JSON.parse(blocks[1]!.split("\n", 2)[1]!) as {
        resolution_coverage: { unresolved: number };
      };
      expect(freshness.resolution_coverage.unresolved).toBe(10);
    } finally {
      await server.close();
    }
  }, 60_000);

  it("impact and trace carry a warning on empty results", async () => {
    const { client, server } = await makeMcpClient(root);
    try {
      const impact = readJson(
        await client.callTool({
          name: "impact",
          arguments: { target: "isolatedFn" },
        }),
      );
      expect(impact.matches).toEqual([]);
      expect(impact.warning).toContain("unresolved");

      const trace = readJson(
        await client.callTool({
          name: "trace",
          arguments: { from: "isolatedFn", to: "missingFn" },
        }),
      );
      expect(trace.path).toEqual([]);
      expect(trace.warning).toContain("unresolved");
    } finally {
      await server.close();
    }
  }, 60_000);

  it("affected keeps the array payload and adds a graph-warning block", async () => {
    const { client, server } = await makeMcpClient(root);
    try {
      const result = await client.callTool({
        name: "affected",
        arguments: { paths: ["src/isolated.ts"] },
      });
      expect(readJson(result)).toEqual([]);
      const blocks = textBlocks(result);
      expect(blocks).toHaveLength(5);
      expect(blocks[1]).toStartWith("@codemap/index_freshness\n");
      expect(blocks[2]).toStartWith("@codemap/graph_warning\n");
      expect(blocks[2]).toContain("unresolved");
      // The fixture imports a file of its own package that doesn't exist.
      expect(blocks[3]).toStartWith("@codemap/warning\n");
      expect(blocks[3]).toContain("codemap-unresolvable-fixture/missing");
      expect(blocks[4]).toStartWith("@codemap/affected_summary\n");
    } finally {
      await server.close();
    }
  }, 60_000);
});

describe("HTTP resolution coverage — unresolvable fixture", () => {
  let port = 0;
  let root = "";
  beforeAll(async () => {
    root = await indexedFixture("unresolvable-imports");
    port = await startHttpServer(root);
  }, 60_000);

  it("context carries coverage in the envelope and freshness", async () => {
    const r = await postTool(port, "context", {});
    expect(r.json.resolution_coverage).toMatchObject({
      resolved: 2,
      external: 2,
      unresolved: 10,
    });
    expect(r.json.index_freshness.resolution_coverage.unresolved).toBe(10);
  }, 60_000);

  it("impact carries the warning inside the JSON envelope", async () => {
    const r = await postTool(port, "impact", { target: "isolatedFn" });
    expect(r.json.matches).toEqual([]);
    expect(r.json.warning).toContain("unresolved");
  }, 60_000);

  it("affected keeps the array payload and adds a warning header", async () => {
    const r = await postTool(port, "affected", { paths: ["src/isolated.ts"] });
    expect(r.json).toEqual([]);
    expect(r.headers.get("x-codemap-graph-warning")).toContain("unresolved");
  }, 60_000);
});

describe("HTTP resolution coverage — non-Latin specifiers", () => {
  let port = 0;
  beforeAll(async () => {
    const root = await indexedFixture("non-latin-imports");
    port = await startHttpServer(root);
  }, 60_000);

  it("returns an ASCII graph warning header for non-Latin specifiers", async () => {
    const r = await postTool(port, "affected", { paths: ["src/isolated.ts"] });
    expect(r.status).toBe(200);
    expect(r.json).toEqual([]);
    const header = r.headers.get("x-codemap-graph-warning");
    expect(header).toMatch(/^[ -~]+$/);
    const warning = decodeURIComponent(header ?? "");
    expect(warning).toContain("./未生成-a");
  }, 60_000);
});

describe("transport surfaces — healthy fixture", () => {
  let root = "";
  beforeAll(async () => {
    root = await indexedFixture("healthy-imports");
  }, 60_000);

  it("MCP context reports zero unresolved and no graph warning block", async () => {
    const { client, server } = await makeMcpClient(root);
    try {
      const payload = readJson(
        await client.callTool({ name: "context", arguments: {} }),
      );
      expect(payload.resolution_coverage).toMatchObject({
        unresolved: 0,
        unresolved_ratio: 0,
      });
      const affected = await client.callTool({
        name: "affected",
        arguments: { paths: ["src/isolated.ts"] },
      });
      expect(readJson(affected)).toEqual([]);
      expect(
        textBlocks(affected).some((block) =>
          block.startsWith("@codemap/graph_warning\n"),
        ),
      ).toBe(false);
    } finally {
      await server.close();
    }
  }, 60_000);

  it("HTTP affected has no graph warning header", async () => {
    const port = await startHttpServer(root);
    const r = await postTool(port, "affected", { paths: ["src/isolated.ts"] });
    expect(r.json).toEqual([]);
    expect(r.headers.get("x-codemap-graph-warning")).toBeNull();
  }, 60_000);
});
