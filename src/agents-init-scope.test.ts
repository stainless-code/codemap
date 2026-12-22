import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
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

function makeProject(): { dir: string; home: string } {
  return {
    dir: mkdtempSync(join(tmpdir(), "codemap-297p1-proj-")),
    home: mkdtempSync(join(tmpdir(), "codemap-297p1-home-")),
  };
}

function cleanup(dir: string, home: string): void {
  rmSync(dir, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
}

const WINDSURF_HOME = join(".codeium", "windsurf", "mcp_config.json");

function homeEntries(home: string): string[] {
  return readdirSync(home);
}

describe("agents init scope part 1 (real CLI)", () => {
  it("bare run writes only .agents/ plus codemap state, HOME untouched", () => {
    const { dir, home } = makeProject();
    try {
      const r = runCli(dir, home, []);
      expect(r.status).toBe(0);
      expect(
        existsSync(join(dir, ".agents", "skills", "codemap", "SKILL.md")),
      ).toBe(true);
      const top = readdirSync(dir).sort();
      expect(top.filter((n) => n !== ".agents" && n !== ".codemap")).toEqual(
        [],
      );
      expect(homeEntries(home)).toEqual([]);
    } finally {
      cleanup(dir, home);
    }
  });

  it("--mcp prints without writing; --mcp --write writes; --write alone writes", () => {
    const { dir, home } = makeProject();
    try {
      const printed = runCli(dir, home, ["--mcp"]);
      expect(printed.status).toBe(0);
      expect(printed.stdout).toContain(".cursor/mcp.json");
      expect(printed.stdout).toContain("codemap");
      expect(existsSync(join(dir, ".cursor", "mcp.json"))).toBe(false);
      expect(existsSync(join(dir, ".mcp.json"))).toBe(false);
      expect(homeEntries(home)).toEqual([]);

      const written = runCli(dir, home, ["--force", "--mcp", "--write"]);
      expect(written.status).toBe(0);
      expect(existsSync(join(dir, ".cursor", "mcp.json"))).toBe(true);
      expect(existsSync(join(dir, ".mcp.json"))).toBe(true);
      expect(existsSync(join(home, WINDSURF_HOME))).toBe(false);
    } finally {
      cleanup(dir, home);
    }

    const second = makeProject();
    try {
      const r = runCli(second.dir, second.home, ["--write"]);
      expect(r.status).toBe(0);
      expect(existsSync(join(second.dir, ".cursor", "mcp.json"))).toBe(true);
      expect(existsSync(join(second.home, WINDSURF_HOME))).toBe(false);
    } finally {
      cleanup(second.dir, second.home);
    }
  });

  it("--agent is exact scope, with vscode/claude-code/gemini aliases", () => {
    const { dir, home } = makeProject();
    try {
      const r = runCli(dir, home, ["--agent", "cursor", "--mcp", "--write"]);
      expect(r.status).toBe(0);
      expect(existsSync(join(dir, ".cursor", "mcp.json"))).toBe(true);
      expect(existsSync(join(dir, ".cursor", "rules"))).toBe(true);
      expect(existsSync(join(dir, ".mcp.json"))).toBe(false);
      expect(existsSync(join(dir, ".vscode", "mcp.json"))).toBe(false);
      expect(homeEntries(home)).toEqual([]);
    } finally {
      cleanup(dir, home);
    }

    const aliases: [string, string[]][] = [
      [
        "vscode",
        [
          join(".vscode", "mcp.json"),
          join(".github", "copilot-instructions.md"),
        ],
      ],
      ["claude-code", [".mcp.json", "CLAUDE.md"]],
      ["gemini", [join(".gemini", "settings.json"), "GEMINI.md"]],
    ];
    for (const [alias, files] of aliases) {
      const p = makeProject();
      try {
        const r = runCli(p.dir, p.home, ["--agent", alias, "--mcp", "--write"]);
        expect(r.status).toBe(0);
        for (const f of files) expect(existsSync(join(p.dir, f))).toBe(true);
        expect(existsSync(join(p.dir, ".cursor", "mcp.json"))).toBe(false);
      } finally {
        cleanup(p.dir, p.home);
      }
    }
  });

  it("unknown --agent ids are an error listing valid ids, constructor included", () => {
    const { dir, home } = makeProject();
    try {
      for (const bad of ["constructor", "nope"]) {
        const r = runCli(dir, home, ["--agent", bad]);
        expect(r.status).toBe(1);
        expect(r.stderr).toContain("unknown agent");
        expect(r.stderr).toContain("vscode");
        expect(r.stderr).toContain("cursor");
      }
      expect(existsSync(join(dir, ".agents"))).toBe(false);
    } finally {
      cleanup(dir, home);
    }
  });

  it("--all and explicit --agent windsurf reach the user-global Windsurf MCP", () => {
    const { dir, home } = makeProject();
    try {
      const all = runCli(dir, home, ["--all", "--mcp", "--write"]);
      expect(all.status).toBe(0);
      expect(existsSync(join(home, WINDSURF_HOME))).toBe(true);
    } finally {
      cleanup(dir, home);
    }

    const second = makeProject();
    try {
      const r = runCli(second.dir, second.home, [
        "--agent",
        "windsurf",
        "--mcp",
        "--write",
      ]);
      expect(r.status).toBe(0);
      expect(existsSync(join(second.home, WINDSURF_HOME))).toBe(true);
      expect(existsSync(join(second.dir, ".windsurf", "rules"))).toBe(true);
    } finally {
      cleanup(second.dir, second.home);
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
      expect(homeEntries(home)).toEqual([]);
    } finally {
      cleanup(dir, home);
    }
  });

  it("--interactive --mcp is refused", () => {
    const { dir, home } = makeProject();
    try {
      const r = runCli(dir, home, ["--interactive", "--mcp"]);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("cannot be combined");
      expect(existsSync(join(dir, ".agents"))).toBe(false);
    } finally {
      cleanup(dir, home);
    }
  });
});
