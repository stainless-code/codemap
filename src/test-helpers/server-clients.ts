import { afterEach } from "bun:test";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const CLI = join(import.meta.dir, "../index.ts");

export interface Ask {
  (tool: string, args: object, signal?: AbortSignal): Promise<string>;
  pid: number;
  stderr(): string;
  instructions?: string | undefined;
}

type Start = string | { cwd: string };

function rootArgs(start: Start): string[] {
  return typeof start === "string" ? ["--root", start] : [];
}

function folderOf(start: Start): string {
  return typeof start === "string" ? process.cwd() : start.cwd;
}

export function serverClients(): Record<
  "startMcp" | "startHttp",
  (start: Start) => Promise<Ask>
> {
  const stops: (() => Promise<unknown>)[] = [];
  afterEach(async () => {
    for (const stop of stops.splice(0)) await stop();
  });

  async function startMcp(start: Start): Promise<Ask> {
    const client = new Client({ name: "test", version: "0" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [CLI, ...rootArgs(start), "mcp"],
      cwd: folderOf(start),
      stderr: "pipe",
    });
    let stderr = "";
    transport.stderr!.on("data", (chunk) => (stderr += String(chunk)));
    await client.connect(transport);
    stops.push(() => client.close());
    const ask = async (name: string, args: object, signal?: AbortSignal) => {
      const reply = await client.callTool(
        { name, arguments: { ...args } },
        undefined,
        { signal },
      );
      return (reply.content as { text: string }[])[0]!.text;
    };
    return Object.assign(ask, {
      pid: transport.pid!,
      stderr: () => stderr,
      instructions: client.getInstructions(),
    });
  }

  async function startHttp(start: Start): Promise<Ask> {
    const probe = Bun.serve({ port: 0, fetch: () => new Response() });
    const port = String(probe.port);
    await probe.stop(true);
    const server = Bun.spawn(
      [process.execPath, CLI, ...rootArgs(start), "serve", "--port", port],
      { cwd: folderOf(start), stdout: "ignore", stderr: "pipe" },
    );
    let stderr = "";
    void server.stderr.pipeTo(
      new WritableStream({
        write: (chunk) => void (stderr += Buffer.from(chunk).toString()),
      }),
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
    const ask = async (name: string, args: object, signal?: AbortSignal) => {
      const reply = await fetch(`${url}/tool/${name}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(args),
        signal: signal ?? null,
      });
      return reply.text();
    };
    return Object.assign(ask, { pid: server.pid, stderr: () => stderr });
  }

  return { startMcp, startHttp };
}
