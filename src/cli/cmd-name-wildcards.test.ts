import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import type { ChildProcessByStdio } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const indexTs = join(import.meta.dir, "..", "index.ts");
const NAMES = ["Scene", "SceneView", "BigScene", "my_scene", "myXscene"];

const CASES: [string, string[]][] = [
  ["name:%Scene%", ["Scene", "SceneView", "BigScene"]],
  ["name:Scene%", ["Scene", "SceneView"]],
  ["name:%Scene", ["Scene", "BigScene"]],
  ["name:y_s%", []],
  ["name:my_%", ["my_scene"]],
  ["name:my_scene", ["my_scene"]],
  ["name:%y_s%", ["my_scene"]],
  ["name:Scene% kind:const", ["Scene", "SceneView"]],
  ["name:View", []],
  ["name:View kind:const", ["SceneView"]],
  ["name:%scene", ["my_scene", "myXscene"]],
];

let root: string;
let client: Client;
let server: ChildProcessByStdio<null, null, Readable>;
let url: string;

function codemap(...args: string[]): string {
  const proc = Bun.spawnSync([process.execPath, indexTs, ...args], {
    env: { ...process.env, CODEMAP_ROOT: root },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(
      `codemap ${args.join(" ")} exited ${proc.exitCode}: ${proc.stderr.toString()}`,
    );
  }
  return proc.stdout.toString();
}

const names = (json: string) =>
  (JSON.parse(json) as { matches: { name: string }[] }).matches.map(
    (m) => m.name,
  );

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "codemap-name-wildcards-")));
  writeFileSync(join(root, "package.json"), "{}");
  writeFileSync(
    join(root, "a.ts"),
    NAMES.map((name) => `export const ${name} = 1;\n`).join(""),
  );
  codemap("--full");

  client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [indexTs, "--root", root, "mcp", "--no-watch"],
      cwd: root,
      stderr: "ignore",
    }),
  );

  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address() as AddressInfo;
  probe.close();
  server = spawn(
    process.execPath,
    [indexTs, "--root", root, "serve", "--port", String(port), "--no-watch"],
    { cwd: root, stdio: ["ignore", "ignore", "pipe"] },
  );
  url = await new Promise<string>((resolve, reject) => {
    let text = "";
    server.stderr.on("data", (chunk: Buffer) => {
      text += chunk.toString();
      const found = /http:\/\/[\d.]+:\d+/.exec(text);
      if (found) resolve(found[0]);
    });
    server.once("exit", () => reject(new Error(text)));
  });
}, 60_000);

afterAll(async () => {
  await client?.close();
  server?.kill("SIGKILL");
  rmSync(root, { recursive: true, force: true });
});

describe.each(["show", "snippet"])("`%%` in `name:`, %s", (tool) => {
  it("is a wildcard on the command line", () => {
    for (const [query, expected] of CASES) {
      const found = names(codemap(tool, "--query", query, "--json"));
      expect({ query, found }).toEqual({ query, found: expected });
    }
  }, 60_000);

  it("is a wildcard over MCP and HTTP", async () => {
    for (const [query, expected] of CASES) {
      const { content } = await client.callTool({
        name: tool,
        arguments: { query },
      });
      const reply = await fetch(`${url}/tool/${tool}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query }),
      });
      expect({
        query,
        mcp: names((content as { text: string }[])[0]!.text),
        http: names(await reply.text()),
      }).toEqual({ query, mcp: expected, http: expected });
    }
  }, 60_000);
});
