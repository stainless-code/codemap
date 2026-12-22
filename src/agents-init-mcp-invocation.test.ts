import { describe, expect, it, it as anyIt } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

const isWindows = process.platform === "win32";
const itUnix = isWindows ? anyIt.skip : anyIt;

const CLI = join(import.meta.dir, "index.ts");

function runCli(cwd: string, home: string, pathValue: string, args: string[]) {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !k.startsWith("CODEMAP_")) env[k] = v;
  }
  delete env.XDG_CACHE_HOME;
  env.HOME = home;
  env.USERPROFILE = home;
  env.PATH = pathValue;
  env.BUN_RUNTIME_TRANSPILER_CACHE_PATH = "0";
  const r = spawnSync(process.execPath, [CLI, "agents", "init", ...args], {
    cwd,
    env,
    encoding: "utf-8",
    timeout: 60_000,
  });
  return {
    status: r.status ?? 1,
    stdout: r.stdout ?? "",
    stderr: r.stderr ?? "",
  };
}

function makeShimBin(dir: string): string {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  const shim = join(bin, "codemap");
  writeFileSync(shim, `#!/bin/sh\nexec ${process.execPath} ${CLI} "$@"\n`);
  chmodSync(shim, 0o755);
  return bin;
}

function readMcpServers(
  dir: string,
): Record<string, { command: string; args: string[] }> {
  const parsed = JSON.parse(readFileSync(join(dir, ".mcp.json"), "utf-8")) as {
    mcpServers: Record<string, { command: string; args: string[] }>;
  };
  return parsed.mcpServers;
}

describe("agents init --mcp-invocation (real CLI)", () => {
  itUnix(
    "global writes a plain codemap command that starts the MCP server; auto switch replaces it",
    () => {
      const dir = mkdtempSync(join(tmpdir(), "codemap-313-proj-"));
      const home = mkdtempSync(join(tmpdir(), "codemap-313-home-"));
      try {
        const bin = makeShimBin(dir);
        const shimPath = `${bin}${delimiter}${process.env.PATH ?? ""}`;
        writeFileSync(
          join(dir, ".mcp.json"),
          `${JSON.stringify({ mcpServers: { foreign: { command: "node", args: ["x.js"] } } }, null, 2)}\n`,
        );
        writeFileSync(join(dir, "a.ts"), "export const x = 1;\n");

        const globalRun = runCli(dir, home, shimPath, [
          "--agent",
          "claude-code",
          "--mcp",
          "--write",
          "--mcp-invocation",
          "global",
        ]);
        expect(globalRun.status, globalRun.stderr).toBe(0);
        expect(globalRun.stdout).toContain("global");
        let servers = readMcpServers(dir);
        expect(servers.foreign).toBeDefined();
        expect(servers.codemap).toEqual({
          command: "codemap",
          args: ["mcp", "--watch"],
        });

        const entry = servers.codemap;
        const input = [
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2024-11-05",
              capabilities: {},
              clientInfo: { name: "test", version: "0" },
            },
          }),
          JSON.stringify({
            jsonrpc: "2.0",
            method: "notifications/initialized",
          }),
          JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/list",
            params: {},
          }),
          "",
        ].join("\n");
        const env: Record<string, string> = {};
        for (const [k, v] of Object.entries(process.env)) {
          if (v !== undefined) env[k] = v;
        }
        env.PATH = shimPath;
        env.HOME = home;
        const spawned = spawnSync(entry.command, entry.args, {
          cwd: dir,
          env,
          input,
          encoding: "utf-8",
          timeout: 30_000,
        });
        expect(spawned.status).toBe(0);
        const toolsReply = (spawned.stdout ?? "")
          .split("\n")
          .map((l) => {
            try {
              return JSON.parse(l) as {
                id?: number;
                result?: { tools?: { name: string }[] };
              };
            } catch {
              return undefined;
            }
          })
          .find((d) => d?.id === 2);
        expect(toolsReply?.result?.tools?.map((t) => t.name)).toContain(
          "query",
        );

        const autoRun = runCli(dir, home, shimPath, [
          "--agent",
          "claude-code",
          "--mcp",
          "--write",
        ]);
        expect(autoRun.status, autoRun.stderr).toBe(0);
        servers = readMcpServers(dir);
        expect(servers.foreign).toBeDefined();
        expect(servers.codemap.command).toBe("npx");
        expect(servers.codemap.args[0]).toBe("@stainless-code/codemap@latest");
      } finally {
        rmSync(dir, { recursive: true, force: true });
        rmSync(home, { recursive: true, force: true });
      }
    },
  );

  it("global without codemap on PATH still writes, warns clearly, and names the declared version", () => {
    const dir = mkdtempSync(join(tmpdir(), "codemap-313-proj-"));
    const home = mkdtempSync(join(tmpdir(), "codemap-313-home-"));
    const emptyBin = mkdtempSync(join(tmpdir(), "codemap-313-bin-"));
    try {
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({
          devDependencies: { "@stainless-code/codemap": "^1.2.3" },
        }),
      );
      const r = runCli(dir, home, emptyBin, [
        "--agent",
        "claude-code",
        "--mcp",
        "--write",
        "--mcp-invocation=global",
      ]);
      expect(r.status, r.stderr).toBe(0);
      expect(readMcpServers(dir).codemap.command).toBe("codemap");
      expect(`${r.stdout}${r.stderr}`).toContain("not found on PATH");
      expect(`${r.stdout}${r.stderr}`).toContain("^1.2.3");
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
      rmSync(emptyBin, { recursive: true, force: true });
    }
  });

  it("global prints without writing when --write is absent", () => {
    const dir = mkdtempSync(join(tmpdir(), "codemap-313-proj-"));
    const home = mkdtempSync(join(tmpdir(), "codemap-313-home-"));
    try {
      const bin = makeShimBin(dir);
      const shimPath = `${bin}${delimiter}${process.env.PATH ?? ""}`;
      const r = runCli(dir, home, shimPath, [
        "--agent",
        "claude-code",
        "--mcp",
        "--mcp-invocation",
        "global",
      ]);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toContain('"command": "codemap"');
      expect(existsSync(join(dir, ".mcp.json"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });
});
