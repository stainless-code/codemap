import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLI = join(import.meta.dir, "index.ts");

function runCli(cwd: string, home: string, args: string[]) {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !k.startsWith("CODEMAP_")) env[k] = v;
  }
  delete env.XDG_CACHE_HOME;
  env.HOME = home;
  env.USERPROFILE = home;
  env.BUN_RUNTIME_TRANSPILER_CACHE_PATH = "0";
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

function makeProject() {
  return {
    dir: mkdtempSync(join(tmpdir(), "codemap-297p3-proj-")),
    home: mkdtempSync(join(tmpdir(), "codemap-297p3-home-")),
  };
}

function cleanup(p: { dir: string; home: string }): void {
  rmSync(p.dir, { recursive: true, force: true });
  rmSync(p.home, { recursive: true, force: true });
}

function writeFile(root: string, rel: string, content: string): void {
  const abs = join(root, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, content, "utf-8");
}

function stableJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function snapshotTree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string, prefix: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const rel = prefix ? `${prefix}/${name}` : name;
      if (rel === ".codemap") continue;
      const abs = join(dir, name);
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) out[rel] = `link:${readlinkSync(abs)}`;
      else if (st.isDirectory()) walk(abs, rel);
      else out[rel] = readFileSync(abs, "utf-8");
    }
  };
  walk(root, "");
  return out;
}

function writeJson(dir: string, rel: string, value: unknown): void {
  writeFile(dir, rel, stableJson(value));
}

function seedUserProject(dir: string): void {
  writeFile(dir, "CLAUDE.md", "# Mine\n\nHouse rules.\n");
  writeFile(dir, "AGENTS.md", "# Team\n\nDo things.\n");
  writeFile(dir, "GEMINI.md", "# Gemini notes\n");
  writeFile(dir, ".github/copilot-instructions.md", "# Copilot notes\n");
  writeFile(dir, ".agents/rules/team.md", "# Team rule\n");
  writeFile(dir, ".cursor/rules/team.mdc", "# Team cursor\n");
  writeJson(dir, ".cursor/mcp.json", { editor: "cursor" });
  writeJson(dir, ".vscode/mcp.json", { inputs: [] });
  writeJson(dir, ".mcp.json", { foreign: true });
  writeJson(dir, ".gemini/settings.json", { theme: "dark" });
  writeJson(dir, ".claude/settings.json", { model: "x" });
  writeFile(dir, ".git/hooks/post-commit", "#!/bin/sh\necho mine\n");
  chmodSync(join(dir, ".git", "hooks", "post-commit"), 0o755);
}

function roundTrip(linkMode: "symlink" | "copy"): void {
  const p = makeProject();
  try {
    seedUserProject(p.dir);
    const before = snapshotTree(p.dir);
    const installArgs = [
      "--all",
      "--force",
      "--mcp",
      "--write",
      "--git-hooks",
      "--link-mode",
      linkMode,
    ];
    const installed = runCli(p.dir, p.home, installArgs);
    expect(installed.status, installed.stderr).toBe(0);
    expect(
      existsSync(join(p.home, ".codeium", "windsurf", "mcp_config.json")),
    ).toBe(true);

    const removed = runCli(p.dir, p.home, ["--all", "--uninstall"]);
    expect(removed.status, removed.stderr).toBe(0);
    expect(removed.stdout).toContain("CLAUDE.md");
    expect(removed.stdout).toContain(".codemap");
    expect(snapshotTree(p.dir)).toEqual(before);
    expect(
      statSync(join(p.dir, ".git", "hooks", "post-commit")).mode & 0o777,
    ).toBe(0o755);
    expect(
      existsSync(join(p.home, ".codeium", "windsurf", "mcp_config.json")),
    ).toBe(false);
    expect(existsSync(join(p.dir, ".windsurf"))).toBe(false);
    expect(existsSync(join(p.dir, ".clinerules"))).toBe(false);

    const again = runCli(p.dir, p.home, ["--all", "--uninstall"]);
    expect(again.status).toBe(0);
    expect(again.stdout).toContain("Nothing to remove");
    expect(snapshotTree(p.dir)).toEqual(before);
  } finally {
    cleanup(p);
  }
}

describe("agents init --uninstall (real CLI)", () => {
  it("install then uninstall restores the user's tree byte-identical (symlink mode)", () => {
    roundTrip("symlink");
  });

  it("install then uninstall restores the user's tree byte-identical (copy mode)", () => {
    roundTrip("copy");
  });

  it("keeps CRLF text, text touching the section, and a missing last line break", () => {
    const p = makeProject();
    try {
      writeFile(p.dir, "CLAUDE.md", "Mine\r\n\r\n");
      const installed = runCli(p.dir, p.home, ["--agent", "claude-code"]);
      expect(installed.status, installed.stderr).toBe(0);
      const stripped = runCli(p.dir, p.home, [
        "--agent",
        "claude-code",
        "--uninstall",
      ]);
      expect(stripped.status, stripped.stderr).toBe(0);
      expect(readFileSync(join(p.dir, "CLAUDE.md"), "utf-8")).toBe(
        "Mine\r\n\r\n",
      );

      const block =
        "<!-- codemap-pointer:begin -->\nstale\n<!-- codemap-pointer:end -->";
      writeFile(p.dir, "AGENTS.md", `Before\n${block}\nAfter`);
      writeFile(p.dir, "GEMINI.md", `Only mine\n${block}`);
      writeFile(
        p.dir,
        ".github/copilot-instructions.md",
        `A\n${block}\nB\n${block}\nC\n`,
      );
      const r = runCli(p.dir, p.home, ["--uninstall"]);
      expect(r.status, r.stderr).toBe(0);
      expect(readFileSync(join(p.dir, "AGENTS.md"), "utf-8")).toBe(
        "Before\nAfter",
      );
      expect(readFileSync(join(p.dir, "GEMINI.md"), "utf-8")).toBe(
        "Only mine\n",
      );
      expect(
        readFileSync(
          join(p.dir, ".github", "copilot-instructions.md"),
          "utf-8",
        ),
      ).toBe("A\nB\nC\n");

      writeFile(p.dir, "GEMINI.md", "Mine");
      const gi = runCli(p.dir, p.home, ["--agent", "gemini"]);
      expect(gi.status, gi.stderr).toBe(0);
      const gu = runCli(p.dir, p.home, ["--agent", "gemini", "--uninstall"]);
      expect(gu.status, gu.stderr).toBe(0);
      expect(
        readFileSync(join(p.dir, "GEMINI.md"), "utf-8"),
        "install writes the same blank separator whether or not the file ended in a newline, so the round trip leaves one newline",
      ).toBe("Mine\n");
    } finally {
      cleanup(p);
    }
  });

  it("removes hook files that only codemap wrote", () => {
    const p = makeProject();
    try {
      mkdirSync(join(p.dir, ".git"), { recursive: true });
      const installed = runCli(p.dir, p.home, ["--git-hooks"]);
      expect(installed.status, installed.stderr).toBe(0);
      for (const name of ["post-commit", "post-merge", "post-checkout"]) {
        expect(existsSync(join(p.dir, ".git", "hooks", name))).toBe(true);
      }
      const removed = runCli(p.dir, p.home, ["--uninstall"]);
      expect(removed.status, removed.stderr).toBe(0);
      for (const name of ["post-commit", "post-merge", "post-checkout"]) {
        expect(existsSync(join(p.dir, ".git", "hooks", name))).toBe(false);
      }
    } finally {
      cleanup(p);
    }
  });

  it("keeps a foreign codemap MCP entry and names it", () => {
    const p = makeProject();
    try {
      const original = stableJson({
        mcpServers: {
          codemap: {
            command: "node",
            args: ["/work/codemap-notes/server.js"],
          },
          foreign: { command: "node", args: ["other.js"] },
        },
      });
      writeFile(p.dir, ".cursor/mcp.json", original);
      const r = runCli(p.dir, p.home, ["--agent", "cursor", "--uninstall"]);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toContain("Kept .cursor/mcp.json");
      expect(readFileSync(join(p.dir, ".cursor", "mcp.json"), "utf-8")).toBe(
        original,
      );
    } finally {
      cleanup(p);
    }
  });

  it("never follows a linked .agents/rules folder", () => {
    const p = makeProject();
    try {
      const outsideRules = join(p.home, "outside", "rules");
      writeFile(
        p.home,
        "outside/rules/codemap.md",
        "<!-- codemap-init:managed -->\nkeep\n",
      );
      mkdirSync(join(p.dir, ".agents"), { recursive: true });
      symlinkSync(outsideRules, join(p.dir, ".agents", "rules"), "dir");
      mkdirSync(join(p.dir, ".cursor", "rules"), { recursive: true });
      symlinkSync(
        join("..", "..", ".agents", "rules", "codemap.md"),
        join(p.dir, ".cursor", "rules", "codemap.mdc"),
      );
      const r = runCli(p.dir, p.home, ["--uninstall"]);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toContain("Kept .agents/rules");
      expect(readFileSync(join(outsideRules, "codemap.md"), "utf-8")).toContain(
        "keep",
      );
      expect(existsSync(join(p.dir, ".cursor", "rules", "codemap.mdc"))).toBe(
        false,
      );
    } finally {
      cleanup(p);
    }
  });

  it("keeps a bundled file the user rewrote without codemap's marker", () => {
    const p = makeProject();
    try {
      const installed = runCli(p.dir, p.home, []);
      expect(installed.status, installed.stderr).toBe(0);
      writeFile(p.dir, ".agents/rules/codemap.md", "my own rule\n");
      const r = runCli(p.dir, p.home, ["--uninstall"]);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toContain("Kept .agents/rules/codemap.md");
      expect(
        readFileSync(join(p.dir, ".agents", "rules", "codemap.md"), "utf-8"),
      ).toBe("my own rule\n");
      expect(
        existsSync(join(p.dir, ".agents", "skills", "codemap", "SKILL.md")),
      ).toBe(false);
    } finally {
      cleanup(p);
    }
  });

  it("scoped uninstall removes only that agent's pieces", () => {
    const p = makeProject();
    try {
      const installed = runCli(p.dir, p.home, [
        "--all",
        "--force",
        "--mcp",
        "--write",
      ]);
      expect(installed.status, installed.stderr).toBe(0);
      const r = runCli(p.dir, p.home, ["--agent", "cursor", "--uninstall"]);
      expect(r.status, r.stderr).toBe(0);
      expect(existsSync(join(p.dir, ".cursor", "rules", "codemap.mdc"))).toBe(
        false,
      );
      expect(existsSync(join(p.dir, ".cursor", "mcp.json"))).toBe(false);
      expect(readFileSync(join(p.dir, "CLAUDE.md"), "utf-8")).toContain(
        "codemap-pointer:begin",
      );
      expect(existsSync(join(p.dir, ".agents", "rules", "codemap.md"))).toBe(
        true,
      );
    } finally {
      cleanup(p);
    }
  });

  it("user-global Windsurf MCP is removed only with an explicit windsurf scope", () => {
    const p = makeProject();
    try {
      const rel = join(".codeium", "windsurf", "mcp_config.json");
      const original = `{\n    "mcpServers": {\n        "codemap": {\n            "command": "npx",\n            "args": [\n                "@stainless-code/codemap@latest",\n                "mcp",\n                "--watch"\n            ]\n        },\n        "foreign": {\n            "command": "node",\n            "args": [\n                "other.js"\n            ]\n        }\n    }\n}\n`;
      writeFile(p.home, rel, original);
      const unscoped = runCli(p.dir, p.home, ["--uninstall"]);
      expect(unscoped.status, unscoped.stderr).toBe(0);
      expect(readFileSync(join(p.home, rel), "utf-8")).toBe(original);

      const scoped = runCli(p.dir, p.home, [
        "--agent",
        "windsurf",
        "--uninstall",
      ]);
      expect(scoped.status, scoped.stderr).toBe(0);
      const after = readFileSync(join(p.home, rel), "utf-8");
      const parsed = JSON.parse(after) as {
        mcpServers: Record<string, unknown>;
      };
      expect(parsed.mcpServers.codemap).toBeUndefined();
      expect(parsed.mcpServers.foreign).toBeDefined();
      expect(after).toContain('\n    "mcpServers"');
    } finally {
      cleanup(p);
    }
  });

  it("an unparseable MCP file is named, untouched, and does not stop the rest", () => {
    const p = makeProject();
    try {
      const installed = runCli(p.dir, p.home, [
        "--agent",
        "copilot",
        "--mcp",
        "--write",
      ]);
      expect(installed.status, installed.stderr).toBe(0);
      writeFile(p.dir, ".vscode/mcp.json", "{oops\n");
      const r = runCli(p.dir, p.home, ["--uninstall"]);
      expect(r.status).toBe(1);
      expect(`${r.stdout}${r.stderr}`).toContain(".vscode/mcp.json");
      expect(readFileSync(join(p.dir, ".vscode", "mcp.json"), "utf-8")).toBe(
        "{oops\n",
      );
      expect(
        existsSync(join(p.dir, ".github", "copilot-instructions.md")),
      ).toBe(false);
    } finally {
      cleanup(p);
    }
  });

  it("refuses --uninstall with install-only flags, then says nothing to remove", () => {
    const p = makeProject();
    try {
      for (const args of [
        ["--uninstall", "--force"],
        ["--uninstall", "--mcp"],
        ["--uninstall", "--write"],
        ["--uninstall", "--interactive"],
        ["--uninstall", "--git-hooks"],
        ["--uninstall", "--no-git-hooks"],
      ]) {
        const r = runCli(p.dir, p.home, args);
        expect(r.status).toBe(1);
        expect(r.stderr).toContain("--uninstall cannot be combined");
      }
      expect(existsSync(join(p.dir, ".agents"))).toBe(false);
      const plain = runCli(p.dir, p.home, ["--uninstall"]);
      expect(plain.status, plain.stderr).toBe(0);
      expect(plain.stdout).toContain("Nothing to remove");
    } finally {
      cleanup(p);
    }
  });
});
