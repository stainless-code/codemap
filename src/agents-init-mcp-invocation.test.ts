import { describe, expect, it } from "bun:test";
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

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const isWindows = process.platform === "win32";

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
  if (isWindows) {
    writeFileSync(
      join(bin, "codemap.cmd"),
      `@echo off\r\n"${process.execPath}" "${CLI}" %*\r\n`,
    );
  } else {
    const shim = join(bin, "codemap");
    writeFileSync(shim, `#!/bin/sh\nexec ${process.execPath} ${CLI} "$@"\n`);
    chmodSync(shim, 0o755);
  }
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
  it("global writes a plain codemap command that starts the MCP server; auto switch replaces it", async () => {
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

      expect(globalRun.stdout).not.toContain("not found on PATH");
      const entry = servers.codemap;
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (v !== undefined) env[k] = v;
      }
      env.PATH = shimPath;
      env.HOME = home;
      const transport = new StdioClientTransport({
        command: entry.command,
        args: entry.args,
        cwd: dir,
        env,
        stderr: "pipe",
      });
      const client = new Client({ name: "test", version: "0" });
      await client.connect(transport);
      try {
        const { tools } = await client.listTools();
        expect(tools.map((t) => t.name)).toContain("query");
      } finally {
        await client.close();
      }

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
  }, 60_000);

  it("global without codemap on PATH still writes and warns to install it globally", () => {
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
      expect(`${r.stdout}${r.stderr}`).toContain("Homebrew");
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
      rmSync(emptyBin, { recursive: true, force: true });
    }
  });

  it("a codemap under node_modules/.bin or a folder named codemap does not count as global", () => {
    const cases: {
      name: string;
      pathOf: (dir: string, empty: string) => string;
    }[] = [
      {
        name: "absolute node_modules/.bin",
        pathOf: (dir, empty) =>
          `${join(dir, "node_modules", ".bin")}${delimiter}${empty}`,
      },
      {
        name: "relative node_modules/.bin",
        pathOf: (_dir, empty) => `node_modules/.bin${delimiter}${empty}`,
      },
      {
        name: "folder named codemap",
        pathOf: (_dir, empty) =>
          `${join(empty, "folderbin")}${delimiter}${empty}`,
      },
    ];
    for (const c of cases) {
      const dir = mkdtempSync(join(tmpdir(), "codemap-313-proj-"));
      const home = mkdtempSync(join(tmpdir(), "codemap-313-home-"));
      const empty = mkdtempSync(join(tmpdir(), "codemap-313-bin-"));
      try {
        const localBin = join(dir, "node_modules", ".bin");
        mkdirSync(localBin, { recursive: true });
        writeFileSync(join(localBin, "codemap"), "#!/bin/sh\nexit 0\n");
        mkdirSync(join(empty, "folderbin", "codemap"), { recursive: true });
        const r = runCli(dir, home, c.pathOf(dir, empty), [
          "--agent",
          "claude-code",
          "--mcp",
          "--write",
          "--mcp-invocation",
          "global",
        ]);
        expect(r.status, `${c.name}: ${r.stderr}`).toBe(0);
        expect(`${r.stdout}${r.stderr}`, c.name).toContain(
          "codemap not found on PATH",
        );
        expect(readMcpServers(dir).codemap.command).toBe("codemap");
      } finally {
        rmSync(dir, { recursive: true, force: true });
        rmSync(home, { recursive: true, force: true });
        rmSync(empty, { recursive: true, force: true });
      }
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
