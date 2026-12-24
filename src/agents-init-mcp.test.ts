import { describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import {
  CODEMAP_MCP_PERMISSION_ALLOW,
  CODEMAP_MCP_SERVER_KEY,
  applyAgentsInitMcp,
  buildMcpServerEntryForDef,
  mergeClaudeCodemapPermissions,
  mergeCodemapMcpServer,
  mergeCodemapVsCodeServer,
  normalizeExistingMcpServersFile,
  normalizeExistingVsCodeMcpFile,
  upsertMcpServersFile,
  verifyCodemapMcpServersFile,
} from "./agents-init-mcp";
import { getAgentsInitMcpTargetDef } from "./agents-init-mcp-registry";
import { buildCodemapMcpSpawn } from "./codemap-invocation";
import type { ResolvedCodemapInvocation } from "./codemap-invocation";
import { tempDirs } from "./test-helpers/temp-dirs";

const tempDir = tempDirs();

const NPM_LOCAL_INVOCATION: ResolvedCodemapInvocation = {
  command: "npx",
  args: ["codemap"],
  installMethod: "project-installed",
  agent: "npm",
};

async function captureLogLines(fn: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  try {
    await fn();
  } finally {
    console.log = original;
  }
  return lines;
}

function seedInstalledCodemapPackage(dir: string): void {
  const packageDir = join(dir, "node_modules", "@stainless-code", "codemap");
  mkdirSync(packageDir, { recursive: true });
  writeFileSync(join(packageDir, "package.json"), "{}");
}

function seedInstalledCodemapProject(dir: string): void {
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({
      devDependencies: { "@stainless-code/codemap": "^1.0.0" },
    }),
  );
  writeFileSync(join(dir, "package-lock.json"), "{}");
  seedInstalledCodemapPackage(dir);
}

function seedPnpmInstalledCodemapProject(dir: string): void {
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({
      devDependencies: { "@stainless-code/codemap": "^1.0.0" },
    }),
  );
  writeFileSync(join(dir, "pnpm-lock.yaml"), "lockfileVersion: 9\n");
  seedInstalledCodemapPackage(dir);
}

function seedBunInstalledCodemapProject(dir: string): void {
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({
      devDependencies: { "@stainless-code/codemap": "^1.0.0" },
    }),
  );
  writeFileSync(join(dir, "bun.lock"), "");
  seedInstalledCodemapPackage(dir);
}

describe("buildCodemapMcpSpawn", () => {
  it("includes workspace root when includeWorkspaceRoot is true", () => {
    expect(buildCodemapMcpSpawn(NPM_LOCAL_INVOCATION, true)).toEqual({
      command: "npx",
      args: ["codemap", "mcp", "--watch", "--root", "${workspaceFolder}"],
    });
  });

  it("omits --root for cwd-based clients", () => {
    expect(buildCodemapMcpSpawn(NPM_LOCAL_INVOCATION, false)).toEqual({
      command: "npx",
      args: ["codemap", "mcp", "--watch"],
    });
  });

  it("adds Amazon Q IDE transport fields for default.json", () => {
    expect(
      buildMcpServerEntryForDef(
        getAgentsInitMcpTargetDef("amazon-q-default"),
        NPM_LOCAL_INVOCATION,
      ),
    ).toEqual({
      command: "npx",
      args: ["codemap", "mcp", "--watch"],
      transportType: "stdio",
      disabled: false,
      timeout: 60,
    });
  });
});

describe("mergeCodemapMcpServer", () => {
  it("preserves foreign MCP servers", () => {
    const merged = mergeCodemapMcpServer(
      {
        mcpServers: {
          other: { command: "npx", args: ["-y", "other-mcp"] },
        },
      },
      buildCodemapMcpSpawn(NPM_LOCAL_INVOCATION, true),
    );
    expect(Object.keys(merged.mcpServers ?? {})).toEqual(["other", "codemap"]);
    expect(merged.mcpServers?.other?.command).toBe("npx");
    expect(merged.mcpServers?.[CODEMAP_MCP_SERVER_KEY]?.args).toContain(
      "${workspaceFolder}",
    );
  });

  it("adds codemap to empty mcpServers", () => {
    const merged = mergeCodemapMcpServer(
      { mcpServers: {} },
      buildCodemapMcpSpawn(NPM_LOCAL_INVOCATION, false),
    );
    expect(Object.keys(merged.mcpServers ?? {})).toEqual(["codemap"]);
  });

  it("adds codemap when mcpServers key is missing", () => {
    const merged = mergeCodemapMcpServer(
      {},
      buildCodemapMcpSpawn(NPM_LOCAL_INVOCATION, false),
    );
    expect(Object.keys(merged.mcpServers ?? {})).toEqual(["codemap"]);
  });
});

describe("normalizeExistingMcpServersFile", () => {
  it("rejects non-object mcpServers", () => {
    expect(() =>
      normalizeExistingMcpServersFile(
        { mcpServers: "not-an-object" },
        { label: ".cursor/mcp.json" },
      ),
    ).toThrow(/mcpServers must be a JSON object/);
  });

  it("rejects non-object mcpServers even with force callers", () => {
    expect(() =>
      normalizeExistingMcpServersFile(
        { mcpServers: ["a", "b"] },
        { label: ".mcp.json" },
      ),
    ).toThrow(/mcpServers must be a JSON object/);
  });
});

describe("mergeClaudeCodemapPermissions", () => {
  it("appends codemap allow without duplicating", () => {
    const once = mergeClaudeCodemapPermissions({
      permissions: { allow: ["Bash(git *)"] },
    });
    expect(once.permissions?.allow).toContain(CODEMAP_MCP_PERMISSION_ALLOW);

    const twice = mergeClaudeCodemapPermissions(once);
    expect(
      twice.permissions?.allow?.filter(
        (x) => x === CODEMAP_MCP_PERMISSION_ALLOW,
      ),
    ).toHaveLength(1);
  });

  it("coerces non-array permissions.allow to empty before append", () => {
    const merged = mergeClaudeCodemapPermissions({
      permissions: { allow: "not-an-array" as unknown as string[] },
    });
    expect(merged.permissions?.allow).toEqual([CODEMAP_MCP_PERMISSION_ALLOW]);
  });
});

describe("mergeCodemapVsCodeServer", () => {
  it("preserves foreign servers and sets stdio type", () => {
    const merged = mergeCodemapVsCodeServer(
      {
        servers: {
          other: { command: "npx", args: ["-y", "other"] },
        },
      },
      buildCodemapMcpSpawn(NPM_LOCAL_INVOCATION, true),
    );
    expect(merged.servers?.other?.command).toBe("npx");
    expect(merged.servers?.[CODEMAP_MCP_SERVER_KEY]).toEqual({
      type: "stdio",
      command: "npx",
      args: ["codemap", "mcp", "--watch", "--root", "${workspaceFolder}"],
    });
  });
});

describe("normalizeExistingVsCodeMcpFile", () => {
  it("rejects non-object servers", () => {
    expect(() =>
      normalizeExistingVsCodeMcpFile(
        { servers: "bad" },
        { label: ".vscode/mcp.json" },
      ),
    ).toThrow(/servers must be a JSON object/);
  });
});

describe("verifyCodemapMcpServersFile", () => {
  it("throws when codemap entry is missing after write", () => {
    const dir = tempDir("codemap-agents-mcp-verify-");
    const path = join(dir, "mcp.json");
    try {
      writeFileSync(
        path,
        `${JSON.stringify({ mcpServers: { other: { command: "x", args: [] } } }, null, 2)}\n`,
        "utf-8",
      );
      expect(() =>
        verifyCodemapMcpServersFile({
          path,
          label: "test mcp.json",
          expectedEntry: buildCodemapMcpSpawn(NPM_LOCAL_INVOCATION, false),
        }),
      ).toThrow(/missing codemap entry/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("applyAgentsInitMcp", () => {
  it("does not freeze a project pin into MCP config when codemap is installed", async () => {
    const dir = tempDir("codemap-agents-mcp-pin-installed-");
    try {
      seedInstalledCodemapProject(dir);
      mkdirSync(join(dir, ".codemap"), { recursive: true });
      writeFileSync(join(dir, ".codemap", "version"), "9.9.9\n");
      await applyAgentsInitMcp({ projectRoot: dir, targets: ["cursor"] });
      const cursor = JSON.parse(
        readFileSync(join(dir, ".cursor", "mcp.json"), "utf-8"),
      ) as {
        mcpServers: Record<string, { command: string; args: string[] }>;
      };
      expect(cursor.mcpServers[CODEMAP_MCP_SERVER_KEY]?.command).toBe("npx");
      expect(cursor.mcpServers[CODEMAP_MCP_SERVER_KEY]?.args).toEqual([
        "codemap",
        "mcp",
        "--watch",
        "--root",
        "${workspaceFolder}",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not follow a project pin when codemap is not installed", async () => {
    const dir = tempDir("codemap-agents-mcp-pin-declared-");
    try {
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({
          devDependencies: { "@stainless-code/codemap": "^1.2.3" },
        }),
      );
      writeFileSync(join(dir, "package-lock.json"), "{}");
      mkdirSync(join(dir, ".codemap"), { recursive: true });
      writeFileSync(join(dir, ".codemap", "version"), "9.9.9\n");
      await applyAgentsInitMcp({ projectRoot: dir, targets: ["cursor"] });
      const cursor = JSON.parse(
        readFileSync(join(dir, ".cursor", "mcp.json"), "utf-8"),
      ) as {
        mcpServers: Record<string, { command: string; args: string[] }>;
      };
      expect(cursor.mcpServers[CODEMAP_MCP_SERVER_KEY]?.args).toEqual([
        "@stainless-code/codemap@^1.2.3",
        "mcp",
        "--watch",
        "--root",
        "${workspaceFolder}",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("tolerates a broken project pin during init", async () => {
    const installed = tempDir("codemap-agents-mcp-bad-pin-installed-");
    const declared = tempDir("codemap-agents-mcp-bad-pin-declared-");
    try {
      seedInstalledCodemapProject(installed);
      mkdirSync(join(installed, ".codemap"), { recursive: true });
      writeFileSync(join(installed, ".codemap", "version"), "^not-a-pin\n");
      await applyAgentsInitMcp({
        projectRoot: installed,
        targets: ["cursor"],
      });
      const installedCursor = JSON.parse(
        readFileSync(join(installed, ".cursor", "mcp.json"), "utf-8"),
      ) as { mcpServers: Record<string, { args: string[] }> };
      expect(installedCursor.mcpServers[CODEMAP_MCP_SERVER_KEY]?.args[0]).toBe(
        "codemap",
      );

      writeFileSync(join(declared, "package.json"), '{"name":"x"}');
      writeFileSync(join(declared, "package-lock.json"), "{}");
      mkdirSync(join(declared, ".codemap"), { recursive: true });
      writeFileSync(join(declared, ".codemap", "version"), "^not-a-pin\n");
      await applyAgentsInitMcp({
        projectRoot: declared,
        targets: ["cursor"],
      });
      const declaredCursor = JSON.parse(
        readFileSync(join(declared, ".cursor", "mcp.json"), "utf-8"),
      ) as { mcpServers: Record<string, { args: string[] }> };
      expect(declaredCursor.mcpServers[CODEMAP_MCP_SERVER_KEY]?.args[0]).toBe(
        "@stainless-code/codemap@latest",
      );
    } finally {
      rmSync(installed, { recursive: true, force: true });
      rmSync(declared, { recursive: true, force: true });
    }
  });

  it("writes pnpm exec spawn when pnpm-lock is present", async () => {
    const dir = tempDir("codemap-agents-mcp-pnpm-");
    try {
      seedPnpmInstalledCodemapProject(dir);
      await applyAgentsInitMcp({ projectRoot: dir, targets: ["cursor"] });
      const cursor = JSON.parse(
        readFileSync(join(dir, ".cursor", "mcp.json"), "utf-8"),
      ) as {
        mcpServers: Record<string, { command: string; args: string[] }>;
      };
      expect(cursor.mcpServers[CODEMAP_MCP_SERVER_KEY]?.command).toBe("pnpm");
      expect(cursor.mcpServers[CODEMAP_MCP_SERVER_KEY]?.args).toEqual([
        "exec",
        "codemap",
        "mcp",
        "--watch",
        "--root",
        "${workspaceFolder}",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("writes bunx spawn when bun.lock is present", async () => {
    const dir = tempDir("codemap-agents-mcp-bun-");
    try {
      seedBunInstalledCodemapProject(dir);
      await applyAgentsInitMcp({ projectRoot: dir, targets: ["cursor"] });
      const cursor = JSON.parse(
        readFileSync(join(dir, ".cursor", "mcp.json"), "utf-8"),
      ) as {
        mcpServers: Record<string, { command: string; args: string[] }>;
      };
      expect(cursor.mcpServers[CODEMAP_MCP_SERVER_KEY]?.command).toBe("bunx");
      expect(cursor.mcpServers[CODEMAP_MCP_SERVER_KEY]?.args).toEqual([
        "codemap",
        "mcp",
        "--watch",
        "--root",
        "${workspaceFolder}",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("writes all default project MCP files", async () => {
    const dir = tempDir("codemap-agents-mcp-all-");
    const fakeHome = tempDir("codemap-agents-mcp-home-");
    try {
      seedInstalledCodemapProject(dir);
      await applyAgentsInitMcp({ projectRoot: dir, homeDir: fakeHome });
      expect(existsSync(join(dir, ".cursor", "mcp.json"))).toBe(true);
      expect(existsSync(join(dir, ".mcp.json"))).toBe(true);
      expect(existsSync(join(dir, ".vscode", "mcp.json"))).toBe(true);
      expect(
        existsSync(join(dir, ".continue", "mcpServers", "codemap-mcp.json")),
      ).toBe(true);
      expect(existsSync(join(dir, ".amazonq", "mcp.json"))).toBe(true);
      expect(existsSync(join(dir, ".amazonq", "default.json"))).toBe(true);
      expect(existsSync(join(dir, ".gemini", "settings.json"))).toBe(true);
      expect(existsSync(join(dir, ".cline", "mcp.json"))).toBe(true);
      expect(existsSync(join(fakeHome, ".cline", "mcp.json"))).toBe(false);

      const vscode = JSON.parse(
        readFileSync(join(dir, ".vscode", "mcp.json"), "utf-8"),
      ) as {
        servers: Record<
          string,
          { type: string; command: string; args?: string[] }
        >;
      };
      expect(vscode.servers[CODEMAP_MCP_SERVER_KEY]?.type).toBe("stdio");
      expect(vscode.servers[CODEMAP_MCP_SERVER_KEY]?.command).toBe("npx");
      expect(vscode.servers[CODEMAP_MCP_SERVER_KEY]?.args).toEqual([
        "codemap",
        "mcp",
        "--watch",
        "--root",
        "${workspaceFolder}",
      ]);

      const amazonDefault = JSON.parse(
        readFileSync(join(dir, ".amazonq", "default.json"), "utf-8"),
      ) as {
        mcpServers: Record<
          string,
          {
            command: string;
            args?: string[];
            transportType?: string;
            disabled?: boolean;
            timeout?: number;
          }
        >;
      };
      expect(amazonDefault.mcpServers[CODEMAP_MCP_SERVER_KEY]).toEqual({
        command: "npx",
        args: ["codemap", "mcp", "--watch"],
        transportType: "stdio",
        disabled: false,
        timeout: 60,
      });

      const amazonLegacy = JSON.parse(
        readFileSync(join(dir, ".amazonq", "mcp.json"), "utf-8"),
      ) as {
        mcpServers: Record<
          string,
          { command: string; args: string[]; transportType?: string }
        >;
      };
      expect(amazonLegacy.mcpServers[CODEMAP_MCP_SERVER_KEY]).toEqual({
        command: "npx",
        args: ["codemap", "mcp", "--watch"],
      });
      expect(
        amazonLegacy.mcpServers[CODEMAP_MCP_SERVER_KEY]?.transportType,
      ).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it("is idempotent for Amazon Q dual MCP files on re-run", async () => {
    const dir = tempDir("codemap-agents-mcp-q-idem-");
    try {
      seedInstalledCodemapProject(dir);
      await applyAgentsInitMcp({
        projectRoot: dir,
        targets: ["amazon-q", "amazon-q-default"],
      });
      const beforeLegacy = readFileSync(
        join(dir, ".amazonq", "mcp.json"),
        "utf-8",
      );
      const beforeDefault = readFileSync(
        join(dir, ".amazonq", "default.json"),
        "utf-8",
      );
      await applyAgentsInitMcp({
        projectRoot: dir,
        targets: ["amazon-q", "amazon-q-default"],
      });
      expect(readFileSync(join(dir, ".amazonq", "mcp.json"), "utf-8")).toBe(
        beforeLegacy,
      );
      expect(readFileSync(join(dir, ".amazonq", "default.json"), "utf-8")).toBe(
        beforeDefault,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("writes project .vscode/mcp.json when vscode target selected", async () => {
    const dir = tempDir("codemap-agents-mcp-vs-");
    try {
      seedInstalledCodemapProject(dir);
      await applyAgentsInitMcp({ projectRoot: dir, targets: ["vscode"] });
      expect(existsSync(join(dir, ".vscode", "mcp.json"))).toBe(true);
      expect(existsSync(join(dir, ".cursor", "mcp.json"))).toBe(false);
      const vscode = JSON.parse(
        readFileSync(join(dir, ".vscode", "mcp.json"), "utf-8"),
      ) as {
        servers: Record<
          string,
          { type: string; command: string; args: string[] }
        >;
      };
      expect(vscode.servers[CODEMAP_MCP_SERVER_KEY]).toEqual({
        type: "stdio",
        command: "npx",
        args: ["codemap", "mcp", "--watch", "--root", "${workspaceFolder}"],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("writes project .cline/mcp.json when cline target selected", async () => {
    const dir = tempDir("codemap-agents-mcp-cl-");
    const fakeHome = tempDir("codemap-agents-mcp-cl-home-");
    try {
      seedInstalledCodemapProject(dir);
      await applyAgentsInitMcp({
        projectRoot: dir,
        homeDir: fakeHome,
        targets: ["cline"],
      });
      expect(existsSync(join(dir, ".cline", "mcp.json"))).toBe(true);
      expect(existsSync(join(fakeHome, ".cline", "mcp.json"))).toBe(false);
      expect(existsSync(join(dir, ".cursor", "mcp.json"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it("writes Windsurf global config only when windsurf target selected", async () => {
    const dir = tempDir("codemap-agents-mcp-ws-");
    const fakeHome = tempDir("codemap-agents-mcp-ws-home-");
    try {
      seedInstalledCodemapProject(dir);
      await applyAgentsInitMcp({
        projectRoot: dir,
        homeDir: fakeHome,
        targets: ["windsurf"],
      });
      expect(
        existsSync(join(fakeHome, ".codeium", "windsurf", "mcp_config.json")),
      ).toBe(true);
      expect(existsSync(join(dir, ".cursor", "mcp.json"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it("writes Cursor and Claude project MCP files", async () => {
    const dir = tempDir("codemap-agents-mcp-");
    try {
      seedInstalledCodemapProject(dir);
      await applyAgentsInitMcp({ projectRoot: dir });
      const cursor = JSON.parse(
        readFileSync(join(dir, ".cursor", "mcp.json"), "utf-8"),
      ) as { mcpServers: Record<string, { args: string[] }> };
      expect(cursor.mcpServers[CODEMAP_MCP_SERVER_KEY]?.args).toContain(
        "${workspaceFolder}",
      );

      const claudeMcp = JSON.parse(
        readFileSync(join(dir, ".mcp.json"), "utf-8"),
      ) as { mcpServers: Record<string, { args: string[] }> };
      expect(claudeMcp.mcpServers[CODEMAP_MCP_SERVER_KEY]?.args).toEqual([
        "codemap",
        "mcp",
        "--watch",
      ]);

      const settings = JSON.parse(
        readFileSync(join(dir, ".claude", "settings.json"), "utf-8"),
      ) as { permissions: { allow: string[] } };
      expect(settings.permissions.allow).toContain(
        CODEMAP_MCP_PERMISSION_ALLOW,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("merges into existing .vscode/mcp.json without clobbering other servers", async () => {
    const dir = tempDir("codemap-agents-mcp-vs-merge-");
    try {
      seedInstalledCodemapProject(dir);
      mkdirSync(join(dir, ".vscode"), { recursive: true });
      writeFileSync(
        join(dir, ".vscode", "mcp.json"),
        `${JSON.stringify(
          {
            servers: {
              foreign: { type: "stdio", command: "node", args: ["server.js"] },
            },
          },
          null,
          2,
        )}\n`,
        "utf-8",
      );
      await applyAgentsInitMcp({ projectRoot: dir, targets: ["vscode"] });
      const parsed = JSON.parse(
        readFileSync(join(dir, ".vscode", "mcp.json"), "utf-8"),
      ) as {
        servers: Record<
          string,
          { type?: string; command: string; args: string[] }
        >;
      };
      expect(parsed.servers.foreign).toEqual({
        type: "stdio",
        command: "node",
        args: ["server.js"],
      });
      expect(parsed.servers[CODEMAP_MCP_SERVER_KEY]?.args).toEqual([
        "codemap",
        "mcp",
        "--watch",
        "--root",
        "${workspaceFolder}",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("is idempotent on vscode re-run", async () => {
    const dir = tempDir("codemap-agents-mcp-vs-idem-");
    try {
      seedInstalledCodemapProject(dir);
      await applyAgentsInitMcp({ projectRoot: dir, targets: ["vscode"] });
      const before = readFileSync(join(dir, ".vscode", "mcp.json"), "utf-8");
      await applyAgentsInitMcp({ projectRoot: dir, targets: ["vscode"] });
      expect(readFileSync(join(dir, ".vscode", "mcp.json"), "utf-8")).toBe(
        before,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("upgrades stale vscode codemap entry without --root on re-run", async () => {
    const dir = tempDir("codemap-agents-mcp-vs-upgrade-");
    try {
      seedInstalledCodemapProject(dir);
      mkdirSync(join(dir, ".vscode"), { recursive: true });
      writeFileSync(
        join(dir, ".vscode", "mcp.json"),
        `${JSON.stringify(
          {
            servers: {
              [CODEMAP_MCP_SERVER_KEY]: {
                type: "stdio",
                command: "npx",
                args: ["codemap", "mcp", "--watch"],
              },
            },
          },
          null,
          2,
        )}\n`,
        "utf-8",
      );
      await applyAgentsInitMcp({ projectRoot: dir, targets: ["vscode"] });
      const parsed = JSON.parse(
        readFileSync(join(dir, ".vscode", "mcp.json"), "utf-8"),
      ) as {
        servers: Record<string, { args: string[] }>;
      };
      expect(parsed.servers[CODEMAP_MCP_SERVER_KEY]?.args).toEqual([
        "codemap",
        "mcp",
        "--watch",
        "--root",
        "${workspaceFolder}",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("merges into existing .cursor/mcp.json without clobbering other servers", async () => {
    const dir = tempDir("codemap-agents-mcp-");
    try {
      seedInstalledCodemapProject(dir);
      mkdirSync(join(dir, ".cursor"), { recursive: true });
      writeFileSync(
        join(dir, ".cursor", "mcp.json"),
        `${JSON.stringify(
          {
            mcpServers: {
              foreign: { command: "node", args: ["server.js"] },
            },
          },
          null,
          2,
        )}\n`,
        "utf-8",
      );
      await applyAgentsInitMcp({ projectRoot: dir, targets: ["cursor"] });
      const parsed = JSON.parse(
        readFileSync(join(dir, ".cursor", "mcp.json"), "utf-8"),
      ) as { mcpServers: Record<string, unknown> };
      expect(parsed.mcpServers.foreign).toEqual({
        command: "node",
        args: ["server.js"],
      });
      expect(parsed.mcpServers[CODEMAP_MCP_SERVER_KEY]).toBeDefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("is idempotent on re-run", async () => {
    const dir = tempDir("codemap-agents-mcp-");
    try {
      seedInstalledCodemapProject(dir);
      await applyAgentsInitMcp({ projectRoot: dir, targets: ["cursor"] });
      const before = readFileSync(join(dir, ".cursor", "mcp.json"), "utf-8");
      await applyAgentsInitMcp({ projectRoot: dir, targets: ["cursor"] });
      expect(readFileSync(join(dir, ".cursor", "mcp.json"), "utf-8")).toBe(
        before,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("leaves an entry equal to what codemap writes completely untouched", () => {
    const dir = tempDir("codemap-agents-mcp-");
    try {
      const path = join(dir, "mcp.json");
      const original =
        '{\n  "mcpServers": {\n    "codemap": { "command": "npx", "args": ["codemap", "mcp", "--watch"] } // keep me\n  }\n}\n';
      writeFileSync(path, original, "utf-8");
      const result = upsertMcpServersFile({
        path,
        label: "mcp.json",
        entry: { command: "npx", args: ["codemap", "mcp", "--watch"] },
        force: false,
        boundaryRoot: dir,
      });
      expect(result).toBe("unchanged");
      expect(readFileSync(path, "utf-8")).toBe(original);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a file that is not valid UTF-8 instead of rewriting it", () => {
    const dir = tempDir("codemap-agents-mcp-");
    try {
      const path = join(dir, "mcp.json");
      const latin1 = Buffer.from(
        '{ "mcpServers": {}, "note": "caf\xe9" }\n',
        "latin1",
      );
      writeFileSync(path, latin1);
      expect(() =>
        upsertMcpServersFile({
          path,
          label: "mcp.json",
          entry: { command: "npx", args: ["codemap", "mcp", "--watch"] },
          force: false,
          boundaryRoot: dir,
        }),
      ).toThrow(/could not parse mcp\.json/);
      expect(readFileSync(path).equals(latin1)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects invalid JSON without --force", async () => {
    const dir = tempDir("codemap-agents-mcp-");
    try {
      seedInstalledCodemapProject(dir);
      mkdirSync(join(dir, ".cursor"), { recursive: true });
      writeFileSync(join(dir, ".cursor", "mcp.json"), "{ not json", "utf-8");
      const lines = await captureLogLines(async () => {
        await expect(
          applyAgentsInitMcp({ projectRoot: dir, targets: ["cursor"] }),
        ).rejects.toThrow(/could not write MCP config for \.cursor\/mcp\.json/);
      });
      expect(lines.join("\n")).toMatch(
        /Could not write \.cursor\/mcp\.json \(.*\): Codemap: could not parse/,
      );
      expect(existsSync(join(dir, ".cursor", "mcp.json"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects non-object mcpServers without --force", async () => {
    const dir = tempDir("codemap-agents-mcp-");
    try {
      seedInstalledCodemapProject(dir);
      mkdirSync(join(dir, ".cursor"), { recursive: true });
      writeFileSync(
        join(dir, ".cursor", "mcp.json"),
        `${JSON.stringify({ mcpServers: "bad" }, null, 2)}\n`,
        "utf-8",
      );
      const lines = await captureLogLines(async () => {
        await expect(
          applyAgentsInitMcp({ projectRoot: dir, targets: ["cursor"] }),
        ).rejects.toThrow(/could not write MCP config for \.cursor\/mcp\.json/);
      });
      expect(lines.join("\n")).toContain("mcpServers must be a JSON object");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects invalid mcpServers shape even with --force", async () => {
    const dir = tempDir("codemap-agents-mcp-");
    try {
      mkdirSync(join(dir, ".cursor"), { recursive: true });
      writeFileSync(
        join(dir, ".cursor", "mcp.json"),
        `${JSON.stringify({ mcpServers: "bad", editor: "cursor" }, null, 2)}\n`,
        "utf-8",
      );
      const lines = await captureLogLines(async () => {
        await expect(
          applyAgentsInitMcp({
            projectRoot: dir,
            targets: ["cursor"],
            force: true,
          }),
        ).rejects.toThrow(/could not write MCP config for \.cursor\/mcp\.json/);
      });
      expect(lines.join("\n")).toContain("mcpServers must be a JSON object");
      const parsed = JSON.parse(
        readFileSync(join(dir, ".cursor", "mcp.json"), "utf-8"),
      ) as { editor: string; mcpServers: unknown };
      expect(parsed.editor).toBe("cursor");
      expect(parsed.mcpServers).toBe("bad");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects invalid VS Code servers shape even with --force", async () => {
    const dir = tempDir("codemap-agents-mcp-vscode-");
    try {
      mkdirSync(join(dir, ".vscode"), { recursive: true });
      writeFileSync(
        join(dir, ".vscode", "mcp.json"),
        `${JSON.stringify({ servers: "bad", editor: "vscode" }, null, 2)}\n`,
        "utf-8",
      );
      const lines = await captureLogLines(async () => {
        await expect(
          applyAgentsInitMcp({
            projectRoot: dir,
            targets: ["vscode"],
            force: true,
          }),
        ).rejects.toThrow(/could not write MCP config for \.vscode\/mcp\.json/);
      });
      expect(lines.join("\n")).toContain("servers must be a JSON object");
      const parsed = JSON.parse(
        readFileSync(join(dir, ".vscode", "mcp.json"), "utf-8"),
      ) as { editor: string; servers: unknown };
      expect(parsed.editor).toBe("vscode");
      expect(parsed.servers).toBe("bad");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects unparseable MCP JSON even with --force", async () => {
    const dir = tempDir("codemap-agents-mcp-");
    try {
      mkdirSync(join(dir, ".cursor"), { recursive: true });
      writeFileSync(join(dir, ".cursor", "mcp.json"), "{ not json", "utf-8");
      const lines = await captureLogLines(async () => {
        await expect(
          applyAgentsInitMcp({
            projectRoot: dir,
            targets: ["cursor"],
            force: true,
          }),
        ).rejects.toThrow(/could not write MCP config for \.cursor\/mcp\.json/);
      });
      expect(lines.join("\n")).toMatch(/Could not write .*could not parse/);
      expect(readFileSync(join(dir, ".cursor", "mcp.json"), "utf-8")).toBe(
        "{ not json",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects unparseable Claude .mcp.json even with --force", async () => {
    const dir = tempDir("codemap-agents-mcp-");
    try {
      writeFileSync(join(dir, ".mcp.json"), "{ not json", "utf-8");
      const lines = await captureLogLines(async () => {
        await expect(
          applyAgentsInitMcp({
            projectRoot: dir,
            targets: ["claude-code"],
            force: true,
          }),
        ).rejects.toThrow(/could not write MCP config for \.mcp\.json/);
      });
      expect(lines.join("\n")).toMatch(/Could not write .*could not parse/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects unparseable .claude/settings.json even with --force", async () => {
    const dir = tempDir("codemap-agents-mcp-");
    try {
      mkdirSync(join(dir, ".claude"), { recursive: true });
      writeFileSync(
        join(dir, ".claude", "settings.json"),
        "{ not json",
        "utf-8",
      );
      const lines = await captureLogLines(async () => {
        await expect(
          applyAgentsInitMcp({
            projectRoot: dir,
            targets: ["claude-code"],
            force: true,
          }),
        ).rejects.toThrow(/could not write MCP config/);
      });
      expect(lines.join("\n")).toMatch(
        /Could not write \.claude\/settings\.json \(Codemap MCP permissions\): .*could not parse/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("coerces malformed permissions.allow with --force without dropping other keys", async () => {
    const dir = tempDir("codemap-agents-mcp-");
    try {
      seedInstalledCodemapProject(dir);
      mkdirSync(join(dir, ".claude"), { recursive: true });
      writeFileSync(
        join(dir, ".claude", "settings.json"),
        `${JSON.stringify(
          {
            permissions: { allow: "bad", deny: ["WebFetch"] },
            editor: "claude",
          },
          null,
          2,
        )}\n`,
        "utf-8",
      );
      await applyAgentsInitMcp({
        projectRoot: dir,
        targets: ["claude-code"],
        force: true,
      });
      const settings = JSON.parse(
        readFileSync(join(dir, ".claude", "settings.json"), "utf-8"),
      ) as {
        editor: string;
        permissions: { allow: string[]; deny: string[] };
      };
      expect(settings.editor).toBe("claude");
      expect(settings.permissions.deny).toEqual(["WebFetch"]);
      expect(settings.permissions.allow).toContain(
        CODEMAP_MCP_PERMISSION_ALLOW,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("merges Claude files without clobbering foreign servers or permissions", async () => {
    const dir = tempDir("codemap-agents-mcp-");
    try {
      seedInstalledCodemapProject(dir);
      writeFileSync(
        join(dir, ".mcp.json"),
        `${JSON.stringify(
          {
            mcpServers: {
              foreign: { command: "node", args: ["other.js"] },
            },
          },
          null,
          2,
        )}\n`,
        "utf-8",
      );
      mkdirSync(join(dir, ".claude"), { recursive: true });
      writeFileSync(
        join(dir, ".claude", "settings.json"),
        `${JSON.stringify(
          {
            permissions: {
              allow: ["Bash(git *)"],
              deny: ["WebFetch"],
            },
          },
          null,
          2,
        )}\n`,
        "utf-8",
      );
      await applyAgentsInitMcp({ projectRoot: dir, targets: ["claude-code"] });
      const mcp = JSON.parse(readFileSync(join(dir, ".mcp.json"), "utf-8")) as {
        mcpServers: Record<string, unknown>;
      };
      expect(mcp.mcpServers.foreign).toEqual({
        command: "node",
        args: ["other.js"],
      });
      expect(mcp.mcpServers[CODEMAP_MCP_SERVER_KEY]).toBeDefined();

      const settings = JSON.parse(
        readFileSync(join(dir, ".claude", "settings.json"), "utf-8"),
      ) as { permissions: { allow: string[]; deny: string[] } };
      expect(settings.permissions.allow).toContain("Bash(git *)");
      expect(settings.permissions.allow).toContain(
        CODEMAP_MCP_PERMISSION_ALLOW,
      );
      expect(settings.permissions.deny).toEqual(["WebFetch"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects malformed permissions.allow without --force", async () => {
    const dir = tempDir("codemap-agents-mcp-");
    try {
      seedInstalledCodemapProject(dir);
      mkdirSync(join(dir, ".claude"), { recursive: true });
      writeFileSync(
        join(dir, ".claude", "settings.json"),
        `${JSON.stringify({ permissions: { allow: "bad" } }, null, 2)}\n`,
        "utf-8",
      );
      await expect(
        applyAgentsInitMcp({ projectRoot: dir, targets: ["claude-code"] }),
      ).rejects.toThrow(/could not write MCP config/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("merges Amazon Q default.json without clobbering foreign keys", async () => {
    const dir = tempDir("codemap-agents-mcp-q-");
    try {
      mkdirSync(join(dir, ".amazonq"), { recursive: true });
      writeFileSync(
        join(dir, ".amazonq", "default.json"),
        `${JSON.stringify(
          {
            mcpServers: {
              foreign: {
                command: "node",
                args: ["other.js"],
                transportType: "stdio",
              },
            },
            someAgentSetting: true,
          },
          null,
          2,
        )}\n`,
        "utf-8",
      );
      await applyAgentsInitMcp({
        projectRoot: dir,
        targets: ["amazon-q-default"],
      });
      const parsed = JSON.parse(
        readFileSync(join(dir, ".amazonq", "default.json"), "utf-8"),
      ) as {
        mcpServers: Record<string, unknown>;
        someAgentSetting?: boolean;
      };
      expect(parsed.someAgentSetting).toBe(true);
      expect(parsed.mcpServers.foreign).toEqual({
        command: "node",
        args: ["other.js"],
        transportType: "stdio",
      });
      expect(parsed.mcpServers[CODEMAP_MCP_SERVER_KEY]).toMatchObject({
        command: "npx",
        transportType: "stdio",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
