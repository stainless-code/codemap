import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { isCodemapHookInstalled } from "./application/git-hooks";
import { parseBootstrapArgs, validateIndexModeArgs } from "./cli";
import { assertSupportedNode, unsupportedNodeMessage } from "./sqlite-db";
import { installCleanGitEnv } from "./test/clean-git-env";
import { CODEMAP_VERSION } from "./version";

installCleanGitEnv();

describe("parseBootstrapArgs", () => {
  test("passes --help through in rest after --root", () => {
    const { root, rest } = parseBootstrapArgs(["--root", "/tmp/foo", "--help"]);
    expect(root).toBe(resolve("/tmp/foo"));
    expect(rest).toEqual(["--help"]);
  });
});

function initGitRepo(dir: string): void {
  const init = spawnSync("git", ["init", "-q"], { cwd: dir, encoding: "utf8" });
  if (init.status !== 0) throw new Error(init.stderr);
}

async function runCli(
  args: string[],
): Promise<{ exitCode: number; out: string; err: string }> {
  const indexTs = join(import.meta.dir, "index.ts");
  const proc = Bun.spawn([Bun.which("bun")!, indexTs, ...args], {
    cwd: join(import.meta.dir, ".."),
    env: { ...process.env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const exitCode = await proc.exited;
  const out = await new Response(proc.stdout).text();
  const err = await new Response(proc.stderr).text();
  return { exitCode, out, err };
}

describe("CLI --help", () => {
  test("exits 0 and prints usage without touching the database", async () => {
    const { exitCode, out, err } = await runCli(["--help"]);
    expect(exitCode).toBe(0);
    expect(out).toContain("Usage:");
    expect(out).toContain("codemap query");
    expect(err).toBe("");
  });

  test("query --help exits 0 and documents --json + --summary + --group-by", async () => {
    const { exitCode, out, err } = await runCli(["query", "--help"]);
    expect(exitCode).toBe(0);
    expect(out).toContain("--json");
    expect(out).toContain("--summary");
    expect(out).toContain("--changed-since");
    expect(out).toContain("--group-by");
    expect(out).toContain("--recipe");
    expect(out).toContain("fan-out");
    expect(out).toContain("codemap query");
    expect(out).toContain("LIMIT");
    expect(err).toBe("");
  });

  test("audit --help exits 0 and documents the v1 surface", async () => {
    const { exitCode, out, err } = await runCli(["audit", "--help"]);
    expect(exitCode).toBe(0);
    expect(out).toContain("codemap audit");
    expect(out).toContain("--baseline <prefix>");
    expect(out).toContain("--files-baseline <name>");
    expect(out).toContain("--dependencies-baseline <name>");
    expect(out).toContain("--deprecated-baseline <name>");
    expect(out).toContain("--no-index");
    expect(out).toContain("--summary");
    expect(out).toContain("query_baselines");
    expect(err).toBe("");
  });

  test("audit with no flags exits 1 and points at the snapshot sources", async () => {
    const { exitCode, err } = await runCli(["audit"]);
    expect(exitCode).toBe(1);
    expect(err).toContain("missing snapshot source");
    expect(err).toContain("--baseline");
  });

  test("query with no SQL exits 1", async () => {
    const { exitCode, err } = await runCli(["query"]);
    expect(exitCode).toBe(1);
    expect(err).toContain("missing SQL");
  });
});

describe("CLI version", () => {
  test.each(["version", "--version", "-V"])(
    "%s prints version and exits 0",
    async (flag) => {
      const { exitCode, out, err } = await runCli([flag]);
      expect(exitCode).toBe(0);
      expect(out.trim()).toBe(CODEMAP_VERSION);
      expect(err).toBe("");
    },
  );
});

describe("validateIndexModeArgs", () => {
  test("allows empty, --full, and --files with paths", () => {
    expect(() => validateIndexModeArgs([])).not.toThrow();
    expect(() => validateIndexModeArgs(["--full"])).not.toThrow();
    expect(() =>
      validateIndexModeArgs(["--files", "a.ts", "b.tsx"]),
    ).not.toThrow();
  });

  test("allows CLI parity verbs", () => {
    for (const verb of [
      "trace",
      "explore",
      "node",
      "file",
      "schema",
      "symbols",
      "unlock",
    ]) {
      expect(() => validateIndexModeArgs([verb])).not.toThrow();
    }
    expect(() =>
      validateIndexModeArgs(["query", "batch", "--stdin"]),
    ).not.toThrow();
  });
});

describe("CLI parity verb dispatch", () => {
  test("trace --help reaches command help (not index-mode guard)", async () => {
    const { exitCode, out, err } = await runCli(["trace", "--help"]);
    expect(exitCode).toBe(0);
    expect(out).toContain("codemap trace");
    expect(err).not.toContain("unexpected argument");
  });

  test("schema --help reaches command help", async () => {
    const { exitCode, out, err } = await runCli(["schema", "--help"]);
    expect(exitCode).toBe(0);
    expect(out).toContain("codemap schema");
    expect(err).not.toContain("unexpected argument");
  });

  test("file --help reaches command help", async () => {
    const { exitCode, out, err } = await runCli(["file", "--help"]);
    expect(exitCode).toBe(0);
    expect(out).toContain("codemap file");
    expect(err).not.toContain("unexpected argument");
  });

  test("explore --help reaches command help", async () => {
    const { exitCode, out, err } = await runCli(["explore", "--help"]);
    expect(exitCode).toBe(0);
    expect(out).toContain("codemap explore");
    expect(err).not.toContain("unexpected argument");
  });

  test("node --help reaches command help", async () => {
    const { exitCode, out, err } = await runCli(["node", "--help"]);
    expect(exitCode).toBe(0);
    expect(out).toContain("codemap node");
    expect(err).not.toContain("unexpected argument");
  });

  test("query batch --help reaches command help", async () => {
    const { exitCode, out, err } = await runCli(["query", "batch", "--help"]);
    expect(exitCode).toBe(0);
    expect(out).toContain("codemap query batch");
    expect(err).not.toContain("unexpected argument");
  });

  test("mcp --help documents CLI twins for query batch", async () => {
    const { exitCode, out, err } = await runCli(["mcp", "--help"]);
    expect(exitCode).toBe(0);
    expect(out).toContain("codemap query batch");
    expect(out).not.toContain("no CLI verb");
    expect(err).toBe("");
  });

  test("trace parse error emits JSON envelope on stdout", async () => {
    const { exitCode, out, err } = await runCli(["trace"]);
    expect(exitCode).toBe(1);
    expect(JSON.parse(out)).toEqual({
      error: expect.stringContaining("--from"),
    });
    expect(err).toBe("");
  });

  test("query batch parse error emits JSON envelope on stdout", async () => {
    const { exitCode, out, err } = await runCli(["query", "batch"]);
    expect(exitCode).toBe(1);
    expect(JSON.parse(out)).toEqual({
      error: expect.stringContaining("--stdin"),
    });
    expect(err).toBe("");
  });

  test("file parse error emits JSON envelope on stdout", async () => {
    const { exitCode, out, err } = await runCli(["file"]);
    expect(exitCode).toBe(1);
    expect(JSON.parse(out)).toEqual({
      error: expect.stringContaining("missing <path>"),
    });
    expect(err).toBe("");
  });

  test("schema parse error emits JSON envelope on stdout", async () => {
    const { exitCode, out, err } = await runCli(["schema", "--nope"]);
    expect(exitCode).toBe(1);
    expect(JSON.parse(out)).toEqual({
      error: expect.stringContaining("unknown option"),
    });
    expect(err).toBe("");
  });

  test("symbols --help reaches command help", async () => {
    const { exitCode, out, err } = await runCli(["symbols", "--help"]);
    expect(exitCode).toBe(0);
    expect(out).toContain("codemap symbols");
    expect(err).not.toContain("unexpected argument");
  });

  test("symbols parse error emits JSON envelope on stdout", async () => {
    const { exitCode, out, err } = await runCli(["symbols"]);
    expect(exitCode).toBe(1);
    expect(JSON.parse(out)).toEqual({
      error: expect.stringContaining("missing <name>"),
    });
    expect(err).toBe("");
  });
});

describe("CLI unknown / invalid args", () => {
  test("typo --versiond exits 1 before DB (stderr)", async () => {
    const { exitCode, out, err } = await runCli(["--versiond"]);
    expect(exitCode).toBe(1);
    expect(out).toBe("");
    expect(err).toContain("unknown option");
    expect(err).toContain("--versiond");
  });

  test("bare subcommand typo exits 1", async () => {
    const { exitCode, err } = await runCli(["notacommand"]);
    expect(exitCode).toBe(1);
    expect(err).toContain("unexpected argument");
  });

  test("agents init rejects positional argument (use --interactive)", async () => {
    const { exitCode, err } = await runCli(["agents", "init", "interactive"]);
    expect(exitCode).toBe(1);
    expect(err).toContain("unexpected argument");
    expect(err).toContain("interactive");
  });

  test("agents init -i rejects --git-hooks combination", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codemap-cli-agents-i-hooks-"));
    try {
      const { exitCode, err } = await runCli([
        "--root",
        dir,
        "agents",
        "init",
        "-i",
        "--git-hooks",
      ]);
      expect(exitCode).toBe(1);
      expect(err).toContain("cannot be combined with --interactive");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("agents init --force --mcp --write writes project MCP configs under --root", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codemap-cli-agents-mcp-"));
    try {
      const { exitCode, err } = await runCli([
        "--root",
        dir,
        "agents",
        "init",
        "--force",
        "--mcp",
        "--write",
      ]);
      expect(exitCode).toBe(0);
      expect(err).toBe("");
      expect(existsSync(join(dir, ".cursor", "mcp.json"))).toBe(true);
      const parsed = JSON.parse(
        readFileSync(join(dir, ".cursor", "mcp.json"), "utf-8"),
      ) as { mcpServers: Record<string, { command: string }> };
      expect(parsed.mcpServers.codemap?.command).toBe("npx");
      expect(existsSync(join(dir, ".vscode", "mcp.json"))).toBe(true);
      const vscode = JSON.parse(
        readFileSync(join(dir, ".vscode", "mcp.json"), "utf-8"),
      ) as { servers: Record<string, { args: string[] }> };
      expect(vscode.servers.codemap?.args).toContain("--root");
      expect(vscode.servers.codemap?.args).toContain("${workspaceFolder}");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("agents init --mcp --write exits 1 with message on unparseable MCP JSON", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codemap-cli-agents-mcp-bad-"));
    try {
      mkdirSync(join(dir, ".agents"), { recursive: true });
      mkdirSync(join(dir, ".cursor"), { recursive: true });
      writeFileSync(join(dir, ".cursor", "mcp.json"), "{ not json", "utf-8");
      const { exitCode, out, err } = await runCli([
        "--root",
        dir,
        "agents",
        "init",
        "--mcp",
        "--write",
      ]);
      expect(exitCode).toBe(1);
      expect(err).toMatch(
        /codemap: could not write MCP config for \.cursor\/mcp\.json/,
      );
      expect(out).toMatch(/could not parse/);
      expect(err).not.toMatch(/at upsertMcpServersFile/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("agents init --mcp --write on existing .agents/ writes MCP only (CLI subprocess)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codemap-cli-agents-mcp-only-"));
    try {
      mkdirSync(join(dir, ".agents"), { recursive: true });
      writeFileSync(join(dir, ".agents", "USER.md"), "keep", "utf-8");
      const { exitCode, err } = await runCli([
        "--root",
        dir,
        "agents",
        "init",
        "--mcp",
        "--write",
      ]);
      expect(exitCode).toBe(0);
      expect(err).toBe("");
      expect(readFileSync(join(dir, ".agents", "USER.md"), "utf-8")).toBe(
        "keep",
      );
      expect(existsSync(join(dir, ".cursor", "mcp.json"))).toBe(true);
      expect(existsSync(join(dir, ".mcp.json"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("agents init --git-hooks on existing .agents/ installs hooks only (CLI subprocess)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codemap-cli-agents-hooks-"));
    try {
      mkdirSync(join(dir, ".agents"), { recursive: true });
      initGitRepo(dir);
      writeFileSync(join(dir, ".agents", "USER.md"), "keep", "utf-8");
      const { exitCode, err } = await runCli([
        "--root",
        dir,
        "agents",
        "init",
        "--git-hooks",
      ]);
      expect(exitCode).toBe(0);
      expect(err).toBe("");
      expect(readFileSync(join(dir, ".agents", "USER.md"), "utf-8")).toBe(
        "keep",
      );
      expect(isCodemapHookInstalled(dir, "post-commit")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("agents init --targets cursor --mcp --write writes Cursor MCP and rules only", async () => {
    const dir = mkdtempSync(
      join(tmpdir(), "codemap-cli-agents-targets-cursor-"),
    );
    try {
      const { exitCode, err } = await runCli([
        "--root",
        dir,
        "agents",
        "init",
        "--force",
        "--targets",
        "cursor",
        "--mcp",
        "--write",
      ]);
      expect(exitCode).toBe(0);
      expect(err).toBe("");
      expect(existsSync(join(dir, ".cursor", "mcp.json"))).toBe(true);
      expect(existsSync(join(dir, ".cursor", "rules"))).toBe(true);
      expect(existsSync(join(dir, ".mcp.json"))).toBe(false);
      expect(existsSync(join(dir, ".continue"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("agents init --targets cursor,copilot --mcp --write writes Cursor and VS Code MCP only", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codemap-cli-agents-targets-cc-"));
    try {
      const { exitCode, err } = await runCli([
        "--root",
        dir,
        "agents",
        "init",
        "--force",
        "--targets",
        "cursor,copilot",
        "--mcp",
        "--write",
      ]);
      expect(exitCode).toBe(0);
      expect(err).toBe("");
      expect(existsSync(join(dir, ".cursor", "mcp.json"))).toBe(true);
      expect(existsSync(join(dir, ".vscode", "mcp.json"))).toBe(true);
      expect(existsSync(join(dir, ".continue"))).toBe(false);
      expect(existsSync(join(dir, ".mcp.json"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("agents init --targets cursor --interactive exits 1", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codemap-cli-agents-targets-i-"));
    try {
      const { exitCode, err } = await runCli([
        "--root",
        dir,
        "agents",
        "init",
        "--targets",
        "cursor",
        "--interactive",
      ]);
      expect(exitCode).toBe(1);
      expect(err).toContain("cannot be combined with --interactive");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("agents init --targets nope exits 1 with valid ids", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codemap-cli-agents-targets-bad-"));
    try {
      const { exitCode, err } = await runCli([
        "--root",
        dir,
        "agents",
        "init",
        "--targets",
        "nope",
      ]);
      expect(exitCode).toBe(1);
      expect(err).toContain("unknown integration");
      expect(err).toContain("cursor");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("agents init --targets windsurf --link-mode copy uses copies not symlinks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codemap-cli-agents-targets-ws-"));
    try {
      const { exitCode, err } = await runCli([
        "--root",
        dir,
        "agents",
        "init",
        "--force",
        "--targets",
        "windsurf",
        "--link-mode",
        "copy",
      ]);
      expect(exitCode).toBe(0);
      expect(err).toBe("");
      const rulePath = join(dir, ".windsurf", "rules", "codemap.md");
      expect(existsSync(rulePath)).toBe(true);
      expect(lstatSync(rulePath).isSymbolicLink()).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("agents init --targets copilot --link-mode copy exits 1", async () => {
    const dir = mkdtempSync(
      join(tmpdir(), "codemap-cli-agents-targets-lm-copilot-"),
    );
    try {
      const { exitCode, err } = await runCli([
        "--root",
        dir,
        "agents",
        "init",
        "--targets",
        "copilot",
        "--link-mode",
        "copy",
      ]);
      expect(exitCode).toBe(1);
      expect(err).toContain("--link-mode is only valid");
      expect(err).toContain("copilot");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("agents init --link-mode symlink without --targets exits 1", async () => {
    const dir = mkdtempSync(
      join(tmpdir(), "codemap-cli-agents-targets-lm-alone-"),
    );
    try {
      const { exitCode, err } = await runCli([
        "--root",
        dir,
        "agents",
        "init",
        "--link-mode",
        "symlink",
      ]);
      expect(exitCode).toBe(1);
      expect(err).toContain("--link-mode is only valid");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("agents init --targets without value exits 1", async () => {
    const dir = mkdtempSync(
      join(tmpdir(), "codemap-cli-agents-targets-empty-"),
    );
    try {
      const { exitCode, err } = await runCli([
        "--root",
        dir,
        "agents",
        "init",
        "--targets",
      ]);
      expect(exitCode).toBe(1);
      expect(err).toContain("--targets requires");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("agents init --targets cursor without --mcp wires rules only", async () => {
    const dir = mkdtempSync(
      join(tmpdir(), "codemap-cli-agents-targets-no-mcp-"),
    );
    try {
      const { exitCode, err } = await runCli([
        "--root",
        dir,
        "agents",
        "init",
        "--force",
        "--targets",
        "cursor",
      ]);
      expect(exitCode).toBe(0);
      expect(err).toBe("");
      expect(existsSync(join(dir, ".cursor", "rules"))).toBe(true);
      expect(existsSync(join(dir, ".cursor", "mcp.json"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("agents init --targets claude-md --mcp --write writes root .mcp.json only", async () => {
    const dir = mkdtempSync(
      join(tmpdir(), "codemap-cli-agents-targets-claude-"),
    );
    try {
      const { exitCode, err } = await runCli([
        "--root",
        dir,
        "agents",
        "init",
        "--force",
        "--targets",
        "claude-md",
        "--mcp",
        "--write",
      ]);
      expect(exitCode).toBe(0);
      expect(err).toBe("");
      expect(existsSync(join(dir, ".mcp.json"))).toBe(true);
      expect(existsSync(join(dir, ".cursor", "mcp.json"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("agents init --force --mcp --write still writes full default MCP set", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codemap-cli-agents-mcp-defaults-"));
    try {
      const { exitCode, err } = await runCli([
        "--root",
        dir,
        "agents",
        "init",
        "--force",
        "--mcp",
        "--write",
      ]);
      expect(exitCode).toBe(0);
      expect(err).toBe("");
      expect(existsSync(join(dir, ".cursor", "mcp.json"))).toBe(true);
      expect(existsSync(join(dir, ".vscode", "mcp.json"))).toBe(true);
      expect(existsSync(join(dir, ".mcp.json"))).toBe(true);
      expect(
        existsSync(join(dir, ".continue", "mcpServers", "codemap-mcp.json")),
      ).toBe(true);
      expect(existsSync(join(dir, ".cline", "mcp.json"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("agents init --targets copilot on existing .agents/ writes copilot instructions only", async () => {
    const dir = mkdtempSync(
      join(tmpdir(), "codemap-cli-agents-targets-copilot-"),
    );
    try {
      mkdirSync(join(dir, ".agents", "rules"), { recursive: true });
      mkdirSync(join(dir, ".agents", "skills", "codemap"), {
        recursive: true,
      });
      writeFileSync(join(dir, ".agents", "USER.md"), "keep", "utf-8");
      writeFileSync(
        join(dir, ".agents", "rules", "codemap.md"),
        "<!-- codemap-init:managed -->\n",
        "utf-8",
      );
      writeFileSync(
        join(dir, ".agents", "skills", "codemap", "SKILL.md"),
        "<!-- codemap-init:managed -->\n",
        "utf-8",
      );
      const { exitCode, err } = await runCli([
        "--root",
        dir,
        "agents",
        "init",
        "--targets",
        "copilot",
      ]);
      expect(exitCode).toBe(0);
      expect(err).toBe("");
      expect(readFileSync(join(dir, ".agents", "USER.md"), "utf-8")).toBe(
        "keep",
      );
      expect(
        readFileSync(join(dir, ".github", "copilot-instructions.md"), "utf-8"),
      ).toContain("Codemap");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("agents init --git-hooks --targets cursor on existing .agents/ composes", async () => {
    const dir = mkdtempSync(
      join(tmpdir(), "codemap-cli-agents-hooks-targets-"),
    );
    try {
      mkdirSync(join(dir, ".agents", "rules"), { recursive: true });
      mkdirSync(join(dir, ".agents", "skills", "codemap"), {
        recursive: true,
      });
      initGitRepo(dir);
      writeFileSync(
        join(dir, ".agents", "rules", "codemap.md"),
        "<!-- codemap-init:managed -->\n",
        "utf-8",
      );
      writeFileSync(
        join(dir, ".agents", "skills", "codemap", "SKILL.md"),
        "<!-- codemap-init:managed -->\n",
        "utf-8",
      );
      const { exitCode, err } = await runCli([
        "--root",
        dir,
        "agents",
        "init",
        "--git-hooks",
        "--targets",
        "cursor",
      ]);
      expect(exitCode).toBe(0);
      expect(err).toBe("");
      expect(isCodemapHookInstalled(dir, "post-commit")).toBe(true);
      expect(existsSync(join(dir, ".cursor", "rules", "codemap.mdc"))).toBe(
        true,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("agents init --git-hooks --mcp --write on existing .agents/ composes side effects", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codemap-cli-agents-combo-"));
    try {
      mkdirSync(join(dir, ".agents"), { recursive: true });
      initGitRepo(dir);
      writeFileSync(join(dir, ".agents", "USER.md"), "keep", "utf-8");
      const { exitCode, err } = await runCli([
        "--root",
        dir,
        "agents",
        "init",
        "--git-hooks",
        "--mcp",
        "--write",
      ]);
      expect(exitCode).toBe(0);
      expect(err).toBe("");
      expect(isCodemapHookInstalled(dir, "post-commit")).toBe(true);
      expect(existsSync(join(dir, ".cursor", "mcp.json"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("--files without paths exits 1 before DB", async () => {
    const { exitCode, err } = await runCli(["--files"]);
    expect(exitCode).toBe(1);
    expect(err).toContain("--files requires at least one path");
  });

  test("--files with only a following flag exits 1", async () => {
    const { exitCode, err } = await runCli(["--files", "--full"]);
    expect(exitCode).toBe(1);
    expect(err).toMatch(
      /--files requires at least one path|unexpected option "--full" after --files/,
    );
  });

  test("--files after --full exits 1", async () => {
    const { exitCode, err } = await runCli(["--full", "--files", "src/x.ts"]);
    expect(exitCode).toBe(1);
    expect(err).toContain("--files must be the first index option");
  });
});

describe("unsupported Node versions (better-sqlite3 segfaults on 22.12/22.13)", () => {
  test("flags Node below 22.14.0 with one line, spares newer and Bun", () => {
    expect(unsupportedNodeMessage("22.12.0", false)).toContain("22.14.0");
    expect(unsupportedNodeMessage("22.13.1", false)).toContain("22.13.1");
    expect(unsupportedNodeMessage("20.19.0", false)).not.toBeNull();
    expect(unsupportedNodeMessage("23.5.0", false)).toContain("23.6.0");
    expect(unsupportedNodeMessage("23.6.0", false)).toBeNull();
    expect(unsupportedNodeMessage("22.14.0", false)).toBeNull();
    expect(unsupportedNodeMessage("22.24.0", false)).toBeNull();
    expect(unsupportedNodeMessage("24.22.3", false)).toBeNull();
    expect(unsupportedNodeMessage("22.12.0", true)).toBeNull();
    expect(() => assertSupportedNode("22.13.0", false)).toThrow(
      "codemap needs Node >=22.14.0, or >=23.6.0 on Node 23 (found 22.13.0)",
    );
    expect(() => assertSupportedNode("22.14.0", false)).not.toThrow();
    expect(() => assertSupportedNode("22.12.0", true)).not.toThrow();
  });
});

function runCliInProject(
  dir: string,
  home: string,
  args: string[],
): { status: number; stdout: string; stderr: string } {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !k.startsWith("CODEMAP_")) env[k] = v;
  }
  env.HOME = home;
  env.USERPROFILE = home;
  const indexTs = join(import.meta.dir, "index.ts");
  const r = spawnSync("bun", [indexTs, ...args], {
    cwd: dir,
    env,
    encoding: "utf-8",
    timeout: 120_000,
  });
  return {
    status: r.status ?? 1,
    stdout: r.stdout ?? "",
    stderr: r.stderr ?? "",
  };
}

describe("JSX in .js files and unreadable files (real CLI)", () => {
  test("a .js file with JSX indexes its symbols and JSX rows", () => {
    const dir = mkdtempSync(join(tmpdir(), "codemap-jsx-js-"));
    const home = mkdtempSync(join(tmpdir(), "codemap-jsx-js-home-"));
    try {
      initGitRepo(dir);
      writeFileSync(
        join(dir, "app.js"),
        'export function Button({ label }) {\n  return <button className="b">{label}</button>;\n}\n',
      );
      const full = runCliInProject(dir, home, ["--full"]);
      expect(full.status, full.stderr).toBe(0);
      const syms = runCliInProject(dir, home, [
        "query",
        "--json",
        "SELECT name FROM symbols WHERE file_path = 'app.js' ORDER BY name",
      ]);
      expect(JSON.parse(syms.stdout)).toEqual([
        { name: "Button" },
        { name: "label" },
      ]);
      const jsx = runCliInProject(dir, home, [
        "query",
        "--json",
        "SELECT COUNT(*) AS n FROM jsx_elements WHERE file_path = 'app.js'",
      ]);
      expect(JSON.parse(jsx.stdout)).toEqual([{ n: 1 }]);
      const errs = runCliInProject(dir, home, [
        "query",
        "--json",
        "SELECT COUNT(*) AS n FROM parse_errors WHERE file_path = 'app.js'",
      ]);
      expect(JSON.parse(errs.stdout)).toEqual([{ n: 0 }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "an unreadable file warns once per run, drops its edges, and heals fully",
    () => {
      const dir = mkdtempSync(join(tmpdir(), "codemap-unreadable-"));
      const home = mkdtempSync(join(tmpdir(), "codemap-unreadable-home-"));
      const locked = join(dir, "locked.ts");
      const deps = () =>
        JSON.parse(
          runCliInProject(dir, home, [
            "query",
            "--json",
            "SELECT from_path, to_path, kind FROM dependencies ORDER BY from_path, to_path, kind",
          ]).stdout,
        ) as unknown;
      const count = (sql: string) =>
        (
          JSON.parse(
            runCliInProject(dir, home, ["query", "--json", sql]).stdout,
          ) as { n: number }[]
        )[0]?.n;
      try {
        initGitRepo(dir);
        writeFileSync(
          locked,
          "export function secret(): number {\n  return 1;\n}\n",
        );
        writeFileSync(
          join(dir, "importer.ts"),
          'import { secret } from "./locked";\nexport function use(): number {\n  return secret();\n}\n',
        );
        const full = runCliInProject(dir, home, ["--full"]);
        expect(full.status, full.stderr).toBe(0);
        const baselineDeps = deps();
        expect(
          count(
            "SELECT COUNT(*) AS n FROM dependencies WHERE to_path = 'locked.ts'",
          ),
        ).toBeGreaterThan(0);

        // Locked: one warning line (relative path, short reason), no rows,
        // importer's edge to it gone.
        chmodSync(locked, 0o000);
        const incr = runCliInProject(dir, home, []);
        expect(incr.status, incr.stderr).toBe(0);
        const warnLine = incr.stderr
          .split("\n")
          .find((l) => l.includes("could not be read"));
        expect(warnLine).toContain(
          "Warning: 1 file(s) could not be read (permission denied): locked.ts",
        );
        expect(warnLine).not.toContain(dir);
        expect(count("SELECT COUNT(*) AS n FROM parse_errors")).toBe(0);
        expect(
          count(
            "SELECT COUNT(*) AS n FROM dependencies WHERE to_path = 'locked.ts'",
          ),
        ).toBe(0);

        // Second run while still locked: nothing to do.
        const again = runCliInProject(dir, home, []);
        expect(again.status, again.stderr).toBe(0);
        expect(again.stdout + again.stderr).toContain("Index is up to date");

        // Heal on an incremental run: edges exactly as the fresh full index.
        chmodSync(locked, 0o644);
        const heal = runCliInProject(dir, home, []);
        expect(heal.status, heal.stderr).toBe(0);
        expect(deps()).toEqual(baselineDeps);

        // Heal via --files after locking again.
        chmodSync(locked, 0o000);
        runCliInProject(dir, home, []);
        chmodSync(locked, 0o644);
        const filesHeal = runCliInProject(dir, home, ["--files", "locked.ts"]);
        expect(filesHeal.status, filesHeal.stderr).toBe(0);
        expect(deps()).toEqual(baselineDeps);

        // And a full run under lock keeps it out with the same warning.
        chmodSync(locked, 0o000);
        const fullLocked = runCliInProject(dir, home, ["--full"]);
        expect(fullLocked.status, fullLocked.stderr).toBe(0);
        expect(fullLocked.stderr).toContain(
          "Warning: 1 file(s) could not be read (permission denied): locked.ts",
        );
        expect(fullLocked.stdout + fullLocked.stderr).not.toContain(
          "parse failure",
        );
        expect(
          count("SELECT COUNT(*) AS n FROM files WHERE path = 'locked.ts'"),
        ).toBe(0);
        expect(
          count(
            "SELECT COUNT(*) AS n FROM dependencies WHERE to_path = 'locked.ts'",
          ),
        ).toBe(0);
        const filesLocked = runCliInProject(dir, home, [
          "--files",
          "locked.ts",
        ]);
        expect(filesLocked.stderr).toContain("could not be read");
        chmodSync(locked, 0o644);
        const fullHeal = runCliInProject(dir, home, ["--full"]);
        expect(fullHeal.status, fullHeal.stderr).toBe(0);
        expect(deps()).toEqual(baselineDeps);
      } finally {
        chmodSync(locked, 0o644);
        rmSync(dir, { recursive: true, force: true });
        rmSync(home, { recursive: true, force: true });
      }
    },
  );
});
