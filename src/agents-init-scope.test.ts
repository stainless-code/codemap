import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLI = join(import.meta.dir, "index.ts");

interface CliResult {
  status: number;
  stdout: string;
  stderr: string;
}

function runCli(cwd: string, home: string, args: string[]): CliResult {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !k.startsWith("CODEMAP_")) env[k] = v;
  }
  env.HOME = home;
  const r = spawnSync("bun", [CLI, "agents", "init", ...args], {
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

function makeProject(): { dir: string; home: string } {
  const dir = mkdtempSync(join(tmpdir(), "codemap-297-proj-"));
  const home = mkdtempSync(join(tmpdir(), "codemap-297-home-"));
  return { dir, home };
}

function cleanup(dir: string, home: string): void {
  rmSync(dir, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
}

function snapshot(root: string, prefix = ""): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(root)) return out;
  for (const ent of readdirSync(root, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
    const full = join(root, ent.name);
    if (ent.isDirectory()) Object.assign(out, snapshot(full, rel));
    else if (ent.isSymbolicLink()) out[rel] = `symlink:${readlinkSync(full)}`;
    else if (ent.isFile()) out[rel] = readFileSync(full, "utf-8");
  }
  return out;
}

function seedForeignCursor(dir: string): void {
  mkdirSync(join(dir, ".cursor", "rules"), { recursive: true });
  writeFileSync(join(dir, ".cursor", "rules", "mine.md"), "mine", "utf-8");
}

describe("agents init scope (real CLI)", () => {
  it("bare run writes only .agents/ (plus codemap state), nothing in HOME", () => {
    const { dir, home } = makeProject();
    try {
      const r = runCli(dir, home, []);
      expect(r.status).toBe(0);
      expect(
        existsSync(join(dir, ".agents", "skills", "codemap", "SKILL.md")),
      ).toBe(true);
      expect(existsSync(join(dir, ".cursor"))).toBe(false);
      expect(existsSync(join(dir, ".mcp.json"))).toBe(false);
      expect(existsSync(join(dir, "CLAUDE.md"))).toBe(false);
      expect(
        existsSync(join(home, ".codeium", "windsurf", "mcp_config.json")),
      ).toBe(false);
      const top = readdirSync(dir).sort();
      expect(top.filter((n) => n !== ".agents" && n !== ".codemap")).toEqual(
        [],
      );
    } finally {
      cleanup(dir, home);
    }
  });

  it("--mcp prints config and writes nothing; --mcp --write writes project defaults only", () => {
    const { dir, home } = makeProject();
    try {
      const printed = runCli(dir, home, ["--mcp"]);
      expect(printed.status).toBe(0);
      expect(printed.stdout).toContain(".cursor/mcp.json");
      expect(printed.stdout).toContain("codemap");
      expect(existsSync(join(dir, ".cursor", "mcp.json"))).toBe(false);
      expect(existsSync(join(dir, ".mcp.json"))).toBe(false);

      const written = runCli(dir, home, ["--force", "--mcp", "--write"]);
      expect(written.status).toBe(0);
      expect(existsSync(join(dir, ".cursor", "mcp.json"))).toBe(true);
      expect(existsSync(join(dir, ".mcp.json"))).toBe(true);
      expect(
        existsSync(join(home, ".codeium", "windsurf", "mcp_config.json")),
      ).toBe(false);
    } finally {
      cleanup(dir, home);
    }
  });

  it("--agent gives exact scope; --all reaches the user-global Windsurf config explicitly", () => {
    const { dir, home } = makeProject();
    try {
      const r = runCli(dir, home, [
        "--force",
        "--agent",
        "cursor",
        "--mcp",
        "--write",
      ]);
      expect(r.status).toBe(0);
      expect(existsSync(join(dir, ".cursor", "mcp.json"))).toBe(true);
      expect(existsSync(join(dir, ".mcp.json"))).toBe(false);
      expect(
        existsSync(join(home, ".codeium", "windsurf", "mcp_config.json")),
      ).toBe(false);

      const all = runCli(dir, home, ["--force", "--all", "--mcp", "--write"]);
      expect(all.status).toBe(0);
      expect(
        existsSync(join(home, ".codeium", "windsurf", "mcp_config.json")),
      ).toBe(true);
    } finally {
      cleanup(dir, home);
    }
  });

  it("--detect wires only hosts with an existing setup and preserves foreign servers", () => {
    const { dir, home } = makeProject();
    try {
      seedForeignCursor(dir);
      mkdirSync(join(dir, ".vscode"), { recursive: true });
      writeFileSync(
        join(dir, ".vscode", "mcp.json"),
        `${JSON.stringify({ servers: { foreign: { type: "stdio", command: "node", args: ["s.js"] } } }, null, 2)}\n`,
        "utf-8",
      );
      const r = runCli(dir, home, ["--force", "--detect", "--mcp", "--write"]);
      expect(r.status).toBe(0);
      expect(existsSync(join(dir, ".cursor", "rules", "codemap.mdc"))).toBe(
        true,
      );
      expect(existsSync(join(dir, ".cursor", "mcp.json"))).toBe(true);
      const vscode = JSON.parse(
        readFileSync(join(dir, ".vscode", "mcp.json"), "utf-8"),
      ) as { servers: Record<string, { command: string }> };
      expect(vscode.servers.foreign?.command).toBe("node");
      expect(vscode.servers.codemap?.command).toBeDefined();
      expect(existsSync(join(dir, ".mcp.json"))).toBe(false);
      expect(existsSync(join(dir, ".cline", "mcp.json"))).toBe(false);
      expect(existsSync(join(dir, "CLAUDE.md"))).toBe(false);
    } finally {
      cleanup(dir, home);
    }
  });

  it("--list and --check change nothing; --check exits non-zero on drift", () => {
    const { dir, home } = makeProject();
    try {
      const before = snapshot(dir);
      const list = runCli(dir, home, ["--list"]);
      expect(list.status).toBe(0);
      expect(snapshot(dir)).toEqual(before);
      const listJson = runCli(dir, home, ["--list", "--json"]);
      expect(listJson.status).toBe(0);
      const parsed = JSON.parse(listJson.stdout) as { items: unknown[] };
      expect(Array.isArray(parsed.items)).toBe(true);
      expect(snapshot(dir)).toEqual(before);

      expect(runCli(dir, home, ["--check"]).status).toBe(1);
      expect(snapshot(dir)).toEqual(before);

      expect(runCli(dir, home, ["--force", "--mcp", "--write"]).status).toBe(0);
      expect(runCli(dir, home, ["--check"]).status).toBe(0);
      const installed = snapshot(dir);
      expect(runCli(dir, home, ["--check", "--json"]).status).toBe(0);
      expect(snapshot(dir)).toEqual(installed);

      writeFileSync(
        join(dir, ".agents", "rules", "codemap.md"),
        "tampered\n",
        "utf-8",
      );
      expect(runCli(dir, home, ["--check"]).status).toBe(1);
    } finally {
      cleanup(dir, home);
    }
  });

  it("--dir initializes exactly that directory", () => {
    const { dir, home } = makeProject();
    try {
      mkdirSync(join(dir, "sub"), { recursive: true });
      const r = runCli(dir, home, ["--dir", "sub"]);
      expect(r.status).toBe(0);
      expect(
        existsSync(
          join(dir, "sub", ".agents", "skills", "codemap", "SKILL.md"),
        ),
      ).toBe(true);
      expect(existsSync(join(dir, ".agents"))).toBe(false);
    } finally {
      cleanup(dir, home);
    }
  });

  it("--uninstall keeps a user-edited bundled file byte-for-byte and removes unedited ones", () => {
    const { dir, home } = makeProject();
    try {
      expect(runCli(dir, home, ["--force"]).status).toBe(0);
      const editedPath = join(dir, ".agents", "rules", "codemap.md");
      const edited = `${readFileSync(editedPath, "utf-8")}\nUSER EDIT\n`;
      writeFileSync(editedPath, edited, "utf-8");
      writeFileSync(join(dir, ".agents", "rules", "mine.md"), "mine", "utf-8");
      const r = runCli(dir, home, ["--uninstall"]);
      expect(r.status).toBe(0);
      expect(readFileSync(editedPath, "utf-8")).toBe(edited);
      expect(
        readFileSync(join(dir, ".agents", "rules", "mine.md"), "utf-8"),
      ).toBe("mine");
      expect(
        existsSync(join(dir, ".agents", "skills", "codemap", "SKILL.md")),
      ).toBe(false);
    } finally {
      cleanup(dir, home);
    }
  });

  it("--uninstall removes only the codemap MCP entry; foreign entries and host keys survive", () => {
    const { dir, home } = makeProject();
    try {
      expect(runCli(dir, home, ["--force", "--mcp", "--write"]).status).toBe(0);
      const cursorPath = join(dir, ".cursor", "mcp.json");
      const cursor = JSON.parse(readFileSync(cursorPath, "utf-8")) as {
        mcpServers: Record<string, unknown>;
      };
      cursor.mcpServers.foreign = { command: "node", args: ["f.js"] };
      writeFileSync(
        cursorPath,
        `${JSON.stringify(cursor, null, 2)}\n`,
        "utf-8",
      );
      const settingsPath = join(dir, ".claude", "settings.json");
      const settings = JSON.parse(
        readFileSync(settingsPath, "utf-8"),
      ) as Record<string, unknown>;
      settings.hostKey = "keep-me";
      writeFileSync(
        settingsPath,
        `${JSON.stringify(settings, null, 2)}\n`,
        "utf-8",
      );

      const r = runCli(dir, home, ["--uninstall", "--all"]);
      expect(r.status).toBe(0);
      const afterCursor = JSON.parse(readFileSync(cursorPath, "utf-8")) as {
        mcpServers: Record<string, unknown>;
      };
      expect(afterCursor.mcpServers.foreign).toEqual({
        command: "node",
        args: ["f.js"],
      });
      expect(afterCursor.mcpServers.codemap).toBeUndefined();
      const afterSettings = JSON.parse(readFileSync(settingsPath, "utf-8")) as {
        hostKey?: string;
        permissions?: { allow?: string[] };
      };
      expect(afterSettings.hostKey).toBe("keep-me");
      expect(afterSettings.permissions?.allow ?? []).not.toContain(
        "mcp__codemap__*",
      );
    } finally {
      cleanup(dir, home);
    }
  });

  it("--uninstall keeps a JSONC MCP file byte-for-byte instead of rewriting its comments", () => {
    const { dir, home } = makeProject();
    try {
      mkdirSync(join(dir, ".vscode"), { recursive: true });
      const jsoncPath = join(dir, ".vscode", "mcp.json");
      const jsonc =
        '{\n  // user comment\n  "servers": { "codemap": { "type": "stdio", "command": "npx", "args": ["codemap"] } }\n}\n';
      writeFileSync(jsoncPath, jsonc, "utf-8");
      const r = runCli(dir, home, ["--uninstall", "--agent", "copilot"]);
      expect(r.status).toBe(0);
      expect(readFileSync(jsoncPath, "utf-8")).toBe(jsonc);
      expect(r.stdout + r.stderr).toContain("Kept");
    } finally {
      cleanup(dir, home);
    }
  });

  it("--uninstall keeps a mirror symlink pointing elsewhere and strips only the pointer block", () => {
    const { dir, home } = makeProject();
    try {
      expect(
        runCli(dir, home, ["--force", "--targets", "cursor,claude-md"]).status,
      ).toBe(0);
      const musePath = join(dir, "CLAUDE.md");
      const withIntro = `MY INTRO\n\n${readFileSync(musePath, "utf-8")}`;
      writeFileSync(musePath, withIntro, "utf-8");
      const outside = join(home, "outside.md");
      writeFileSync(outside, "outside", "utf-8");
      const link = join(dir, ".cursor", "rules", "codemap.mdc");
      rmSync(link, { force: true });
      symlinkSync(outside, link);
      expect(lstatSync(link).isSymbolicLink()).toBe(true);

      const r = runCli(dir, home, [
        "--uninstall",
        "--agent",
        "cursor,claude-md",
      ]);
      expect(r.status).toBe(0);
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      expect(readlinkSync(link)).toBe(outside);
      expect(readFileSync(musePath, "utf-8")).toContain("MY INTRO");
      expect(readFileSync(musePath, "utf-8")).not.toContain(
        "codemap-pointer:begin",
      );
    } finally {
      cleanup(dir, home);
    }
  });

  it("explicit removals stay removed on later default and detect runs", () => {
    const { dir, home } = makeProject();
    try {
      expect(runCli(dir, home, ["--force", "--mcp", "--write"]).status).toBe(0);
      expect(existsSync(join(dir, ".cursor", "mcp.json"))).toBe(true);
      expect(
        runCli(dir, home, ["--uninstall", "--agent", "cursor"]).status,
      ).toBe(0);
      expect(existsSync(join(dir, ".cursor", "mcp.json"))).toBe(false);
      expect(runCli(dir, home, ["--force", "--mcp", "--write"]).status).toBe(0);
      expect(existsSync(join(dir, ".cursor", "mcp.json"))).toBe(false);
      seedForeignCursor(dir);
      expect(
        runCli(dir, home, ["--force", "--detect", "--mcp", "--write"]).status,
      ).toBe(0);
      expect(existsSync(join(dir, ".cursor", "mcp.json"))).toBe(false);
    } finally {
      cleanup(dir, home);
    }
  });

  it("install label requires the package to actually be installed", () => {
    const { dir, home } = makeProject();
    try {
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({
          devDependencies: { "@stainless-code/codemap": "^1.0.0" },
        }),
        "utf-8",
      );
      writeFileSync(join(dir, "package-lock.json"), "{}", "utf-8");
      const namedOnly = runCli(dir, home, ["--force", "--mcp"]);
      expect(namedOnly.status).toBe(0);
      expect(namedOnly.stdout).toContain("@stainless-code/codemap@latest");
      expect(namedOnly.stdout).not.toContain("(project-installed)");

      mkdirSync(join(dir, "node_modules", ".bin"), { recursive: true });
      writeFileSync(join(dir, "node_modules", ".bin", "codemap"), "", "utf-8");
      const installed = runCli(dir, home, ["--force", "--mcp"]);
      expect(installed.status).toBe(0);
      expect(installed.stdout).toContain("(project-installed)");
    } finally {
      cleanup(dir, home);
    }
  });
});
