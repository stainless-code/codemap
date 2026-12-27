import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { createCodemap } from "../api";
import { handleRequest } from "../application/http-server";
import { createMcpServer } from "../application/mcp-server";

export async function askMcp(
  root: string,
  name: string,
  args: object,
): Promise<string[]> {
  await createCodemap({ root });
  const server = createMcpServer({ version: "0", root });
  const client = new Client({ name: "test", version: "0" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  try {
    const { content } = (await client.callTool({
      name,
      arguments: { ...args },
    })) as { content: { text: string }[] };
    return content.map(({ text }) => text);
  } finally {
    await server.close();
  }
}

export async function askHttp(root: string, name: string, args?: object) {
  const http = createServer(
    (req, res) =>
      void handleRequest(req, res, {
        version: "0",
        root,
        host: "127.0.0.1",
        port: 0,
        token: undefined,
      }),
  );
  await new Promise<void>((done) => http.listen(0, "127.0.0.1", done));
  const { port } = http.address() as AddressInfo;
  try {
    const response = await fetch(
      `http://127.0.0.1:${port}/tool/${name}`,
      args && {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(args),
      },
    );
    return {
      body: await response.text(),
      status: response.status,
      warning: response.headers.get("X-Codemap-Warning"),
    };
  } finally {
    http.close();
  }
}
