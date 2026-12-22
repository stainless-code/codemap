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

function setPathEnv(env: Record<string, string>, value: string): void {
  for (const k of Object.keys(env)) {
    if (k.toLowerCase() === "path") delete env[k];
  }
  env.PATH = value;
}

function readPathEnv(): string {
  for (const [k, v] of Object.entries(process.env)) {
    if (k.toLowerCase() === "path" && v !== undefined) return v;
  }
  return "";
}

async function removeTree(root: string): Promise<void> {
  const deadline = Date.now() + (isWindows ? 10_000 : 0);
  for (;;) {
    try {
      rmSync(root, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const retryable =
        isWindows &&
        (code === "EBUSY" ||
          code === "EPERM" ||
          code === "ENOTEMPTY" ||
          code === "EACCES");
      if (!retryable || Date.now() >= deadline) throw error;
      await Bun.sleep(100);
    }
  }
}

function runCli(
  cwd: string,
  home: string,
  pathValue: string,
  args: string[],
  extraEnv?: Record<string, string>,
) {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !k.startsWith("CODEMAP_")) env[k] = v;
  }
  delete env.XDG_CACHE_HOME;
  env.HOME = home;
  env.USERPROFILE = home;
  setPathEnv(env, pathValue);
  if (extraEnv !== undefined) Object.assign(env, extraEnv);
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
    writeFileSync(
      shim,
      `#!/bin/sh\nexec "${process.execPath}" "${CLI}" "$@"\n`,
    );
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
      const shimPath = `${bin}${delimiter}${readPathEnv()}`;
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

      expect(globalRun.stdout).not.toContain("no codemap on PATH");
      const entry = servers.codemap;
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (v !== undefined && !k.startsWith("CODEMAP_")) env[k] = v;
      }
      setPathEnv(env, shimPath);
      env.HOME = home;
      env.USERPROFILE = home;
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
      await removeTree(dir);
      await removeTree(home);
    }
  }, 60_000);

  it("global without codemap on PATH still writes and warns to install it globally", async () => {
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
      expect(`${r.stdout}${r.stderr}`).toContain(
        "no codemap on PATH — these configs need one",
      );
      expect(`${r.stdout}${r.stderr}`).toContain(
        "npm install -g @stainless-code/codemap",
      );
      expect(`${r.stdout}${r.stderr}`).toContain(
        "brew install stainless-code/tap/codemap",
      );
    } finally {
      await removeTree(dir);
      await removeTree(home);
      await removeTree(emptyBin);
    }
  });

  it("a codemap under node_modules/.bin or a folder named codemap does not count as global", async () => {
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
      {
        name: "relative PATH entry",
        pathOf: (_dir, empty) => `bin${delimiter}${empty}`,
      },
      {
        name: "non-executable codemap file",
        pathOf: (_dir, empty) =>
          `${join(empty, "nonexecbin")}${delimiter}${empty}`,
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
        // Runnable fixtures: mode 0755 off Windows, plus a .cmd shim on
        // Windows — otherwise the cases below would pass for the wrong
        // reason (skipped as not runnable, not excluded by path).
        if (!isWindows) chmodSync(join(localBin, "codemap"), 0o755);
        if (isWindows) {
          writeFileSync(join(localBin, "codemap.cmd"), "@echo off\r\n");
        }
        mkdirSync(join(dir, "bin"), { recursive: true });
        writeFileSync(join(dir, "bin", "codemap"), "#!/bin/sh\nexit 0\n");
        if (!isWindows) chmodSync(join(dir, "bin", "codemap"), 0o755);
        if (isWindows) {
          writeFileSync(join(dir, "bin", "codemap.cmd"), "@echo off\r\n");
        }
        // The non-executable case's own fixture: stays 0644, so off Windows
        // it fails X_OK and on Windows the bare name never counts.
        mkdirSync(join(empty, "nonexecbin"), { recursive: true });
        writeFileSync(
          join(empty, "nonexecbin", "codemap"),
          "#!/bin/sh\nexit 0\n",
        );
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
          "no codemap on PATH",
        );
        expect(readMcpServers(dir).codemap.command).toBe("codemap");
      } finally {
        await removeTree(dir);
        await removeTree(home);
        await removeTree(empty);
      }
    }
  }, 120_000);

  it("a codemap in BERRY_BIN_FOLDER does not count as global", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codemap-313-proj-"));
    const home = mkdtempSync(join(tmpdir(), "codemap-313-home-"));
    const emptyBin = mkdtempSync(join(tmpdir(), "codemap-313-bin-"));
    try {
      const bin = makeShimBin(dir);
      const r = runCli(
        dir,
        home,
        `${bin}${delimiter}${emptyBin}`,
        [
          "--agent",
          "claude-code",
          "--mcp",
          "--write",
          "--mcp-invocation",
          "global",
        ],
        { BERRY_BIN_FOLDER: bin },
      );
      expect(r.status, r.stderr).toBe(0);
      expect(`${r.stdout}${r.stderr}`).toContain("no codemap on PATH");
    } finally {
      await removeTree(dir);
      await removeTree(home);
      await removeTree(emptyBin);
    }
  });

  it("print mode without codemap on PATH warns without claiming a write", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codemap-313-proj-"));
    const home = mkdtempSync(join(tmpdir(), "codemap-313-home-"));
    const emptyBin = mkdtempSync(join(tmpdir(), "codemap-313-bin-"));
    try {
      const r = runCli(dir, home, emptyBin, [
        "--agent",
        "claude-code",
        "--mcp",
        "--mcp-invocation",
        "global",
      ]);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toContain("no codemap on PATH");
      const wroteMcpLines = r.stdout
        .split("\n")
        .filter(
          (line) =>
            /^\s*Wrote\s/.test(line) &&
            /mcp\.json|settings\.json|mcp_config\.json/.test(line),
        );
      expect(wroteMcpLines).toEqual([]);
      expect(existsSync(join(dir, ".mcp.json"))).toBe(false);
    } finally {
      await removeTree(dir);
      await removeTree(home);
      await removeTree(emptyBin);
    }
  });

  it("--detect with --mcp-invocation global writes only the detected host", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codemap-313-proj-"));
    const home = mkdtempSync(join(tmpdir(), "codemap-313-home-"));
    try {
      const bin = makeShimBin(dir);
      const shimPath = `${bin}${delimiter}${readPathEnv()}`;
      mkdirSync(join(dir, ".cursor"), { recursive: true });
      writeFileSync(
        join(dir, ".cursor", "mcp.json"),
        `${JSON.stringify({ mcpServers: { foreign: { command: "node", args: ["x.js"] } } }, null, 2)}\n`,
      );
      const r = runCli(dir, home, shimPath, [
        "--detect",
        "--mcp",
        "--write",
        "--mcp-invocation",
        "global",
      ]);
      expect(r.status, r.stderr).toBe(0);
      const parsed = JSON.parse(
        readFileSync(join(dir, ".cursor", "mcp.json"), "utf-8"),
      ) as {
        mcpServers: Record<string, { command: string; args: string[] }>;
      };
      expect(parsed.mcpServers.codemap.command).toBe("codemap");
      expect(parsed.mcpServers.foreign).toBeDefined();
      expect(existsSync(join(dir, ".mcp.json"))).toBe(false);
    } finally {
      await removeTree(dir);
      await removeTree(home);
    }
  });

  it("global prints without writing when --write is absent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codemap-313-proj-"));
    const home = mkdtempSync(join(tmpdir(), "codemap-313-home-"));
    try {
      const bin = makeShimBin(dir);
      const shimPath = `${bin}${delimiter}${readPathEnv()}`;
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
      await removeTree(dir);
      await removeTree(home);
    }
  });
});
