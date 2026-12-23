import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { createCodemap } from "../api";
import { installCodemapTestTeardown } from "../test-helpers/runtime-reset";
import { handleRequest } from "./http-server";
import { createMcpServer } from "./mcp-server";

installCodemapTestTeardown();

const PREFIX = "@codemap/actions\n";
const LONG = "é".repeat(3000);

let root = "";
let http: Server;
let port = 0;

function write(relPath: string, text: string): void {
  const path = join(root, relPath);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, "utf8");
}

function recipe(id: string, actions: string, columns = ""): void {
  write(
    `.codemap/recipes/${id}.sql`,
    `SELECT name, file_path, line_start${columns} FROM symbols ORDER BY name`,
  );
  write(
    `.codemap/recipes/${id}.md`,
    `---\nactions:\n${actions}---\nTest recipe.\n`,
  );
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "codemap-actions-transport-"));
  write("package.json", '{"name":"shop"}\n');
  write("src/a.ts", "export const one = 1;\nexport const two = 2;\n");
  recipe(
    "short",
    '  - type: look\n    description: "Prüfe 100% ✓"\n    command: codemap show {{row.name}}\n',
  );
  recipe(
    "long",
    `  - type: look\n    description: "${LONG}"\n    command: codemap show {{row.name}}\n`,
  );
  recipe("own", "  - type: from-recipe\n", ", 'mine' AS actions");
  const cm = await createCodemap({ root });
  await cm.index({ mode: "full", quiet: true });
  http = createServer((req, res) => {
    void handleRequest(req, res, {
      version: "0.0.0-test",
      root,
      host: "127.0.0.1",
      port: 0,
      token: undefined,
    });
  });
  await new Promise<void>((done) => http.listen(0, "127.0.0.1", done));
  port = (http.address() as { port: number }).port;
}, 60_000);

afterAll(() => {
  http.close();
  rmSync(root, { recursive: true, force: true });
});

async function overMcp(args: Record<string, unknown>) {
  await createCodemap({ root });
  const server = createMcpServer({ version: "0.0.0-test", root });
  const client = new Client({ name: "test-client", version: "0.0.0" });
  const [mine, theirs] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(theirs), client.connect(mine)]);
  try {
    const result = await client.callTool({
      name: "query_recipe",
      arguments: args,
    });
    const texts = (result.content as Array<{ text: string }>).map(
      (block) => block.text,
    );
    return {
      body: texts[0]!,
      actions: texts
        .filter((text) => text.startsWith(PREFIX))
        .map((text) => JSON.parse(text.slice(PREFIX.length))),
    };
  } finally {
    await server.close();
  }
}

async function overHttp(args: Record<string, unknown>) {
  await createCodemap({ root });
  const r = await fetch(`http://127.0.0.1:${port}/tool/query_recipe`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(args),
  });
  const header = r.headers.get("x-codemap-actions");
  return {
    body: await r.text(),
    actions:
      header === null ? undefined : JSON.parse(decodeURIComponent(header)),
  };
}

describe("recipe actions over MCP and HTTP", () => {
  const rows = [
    { name: "one", file_path: "src/a.ts", line_start: 1 },
    { name: "two", file_path: "src/a.ts", line_start: 2 },
  ];

  it("sends plain rows and the actions once", async () => {
    const actions = [
      {
        type: "look",
        description: "Prüfe 100% ✓",
        command: "codemap show {{row.name}}",
      },
    ];
    const mcp = await overMcp({ recipe: "short" });
    expect(JSON.parse(mcp.body)).toEqual(rows);
    expect(mcp.actions).toEqual([actions]);

    const http = await overHttp({ recipe: "short" });
    expect(JSON.parse(http.body)).toEqual(rows);
    expect(http.actions).toEqual(actions);
  });

  it("shortens only the HTTP header when the actions are long", async () => {
    const mcp = await overMcp({ recipe: "long" });
    expect(mcp.actions[0][0].description).toBe(LONG);

    const http = await overHttp({ recipe: "long" });
    expect(http.actions).toEqual([
      { type: "look", command: "codemap show {{row.name}}" },
    ]);
  });

  it("keeps the actions column of a row", async () => {
    const mcp = await overMcp({ recipe: "own" });
    expect(JSON.parse(mcp.body)[0].actions).toBe("mine");
    expect(mcp.actions).toEqual([]);
    expect((await overHttp({ recipe: "own" })).actions).toBeUndefined();
  });

  it("has them as a key next to the groups", async () => {
    const args = { recipe: "short", group_by: "directory" };
    const mcp = await overMcp(args);
    expect(JSON.parse(mcp.body).actions[0].type).toBe("look");
    expect(mcp.actions).toEqual([]);
    const http = await overHttp(args);
    expect(JSON.parse(http.body).actions[0].type).toBe("look");
    expect(http.actions).toBeUndefined();
  });

  it("leaves them out of the messages of other formats", async () => {
    for (const format of ["sarif", "annotations", "codeclimate"]) {
      const args = { recipe: "short", format };
      expect((await overMcp(args)).body, format).not.toContain("actions=");
      expect((await overHttp(args)).body, format).not.toContain("actions=");
    }
  });
});
