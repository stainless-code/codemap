import { afterEach } from "bun:test";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const CLI = join(import.meta.dir, "../index.ts");

export type Ask = (tool: string, args: object) => Promise<string>;

export function serverClients(): Record<
  "startMcp" | "startHttp",
  (root: string) => Promise<Ask>
> {
  const stops: (() => Promise<unknown>)[] = [];
  afterEach(async () => {
    for (const stop of stops.splice(0)) await stop();
  });

  async function startMcp(root: string): Promise<Ask> {
    const client = new Client({ name: "test", version: "0" });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [CLI, "--root", root, "mcp"],
        stderr: "ignore",
      }),
    );
    stops.push(() => client.close());
    return async (name, args) => {
      const reply = await client.callTool({ name, arguments: { ...args } });
      return (reply.content as { text: string }[])[0]!.text;
    };
  }

  async function startHttp(root: string): Promise<Ask> {
    const probe = Bun.serve({ port: 0, fetch: () => new Response() });
    const port = String(probe.port);
    await probe.stop(true);
    const server = Bun.spawn(
      [process.execPath, CLI, "--root", root, "serve", "--port", port],
      { stdout: "ignore", stderr: "ignore" },
    );
    stops.push(() => {
      server.kill();
      return server.exited;
    });
    const url = `http://127.0.0.1:${port}`;
    const isUp = () =>
      fetch(`${url}/health`).then(
        ({ ok }) => ok,
        () => false,
      );
    while (server.exitCode === null && !(await isUp())) await Bun.sleep(50);
    return async (name, args) => {
      const reply = await fetch(`${url}/tool/${name}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(args),
      });
      return reply.text();
    };
  }

  return { startMcp, startHttp };
}
