import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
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

function writeProjectFile(dir: string, rel: string, content: string): void {
  const abs = join(dir, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, content, "utf-8");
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

  it("--detect wires only the host already set up (only Cursor used)", () => {
    const { dir, home } = makeProject();
    try {
      writeProjectFile(
        dir,
        join(".cursor", "rules", "my-rule.mdc"),
        "# mine\n",
      );
      const r = runCli(dir, home, ["--detect"]);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("Cursor");
      expect(r.stdout).toContain(".cursor/rules/my-rule.mdc");
      expect(existsSync(join(dir, ".cursor", "rules", "codemap.mdc"))).toBe(
        true,
      );
      expect(existsSync(join(dir, ".cursor", "mcp.json"))).toBe(false);
      expect(existsSync(join(dir, ".mcp.json"))).toBe(false);
      expect(existsSync(join(dir, "CLAUDE.md"))).toBe(false);
      expect(homeEntries(home)).toEqual([]);
    } finally {
      cleanup(dir, home);
    }
  });

  it("--detect --mcp prints only for the detected host (only CLAUDE.md)", () => {
    const { dir, home } = makeProject();
    try {
      writeProjectFile(dir, "CLAUDE.md", "# Mine\n");
      const r = runCli(dir, home, ["--detect", "--mcp"]);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("CLAUDE.md");
      expect(r.stdout).toContain(".mcp.json");
      expect(r.stdout).not.toContain(".cursor/mcp.json");
      expect(existsSync(join(dir, ".mcp.json"))).toBe(false);
      expect(existsSync(join(dir, ".cursor"))).toBe(false);
      expect(readFileSync(join(dir, "CLAUDE.md"), "utf-8")).toContain(
        "codemap-pointer:begin",
      );
      expect(homeEntries(home)).toEqual([]);
    } finally {
      cleanup(dir, home);
    }
  });

  it("--detect does not count an empty .cursor/ and falls back to a bare run", () => {
    const { dir, home } = makeProject();
    try {
      mkdirSync(join(dir, ".cursor"), { recursive: true });
      const r = runCli(dir, home, ["--detect", "--force"]);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("No existing host setups detected");
      expect(
        existsSync(join(dir, ".agents", "skills", "codemap", "SKILL.md")),
      ).toBe(true);
      expect(existsSync(join(dir, ".cursor", "rules"))).toBe(false);
      expect(homeEntries(home)).toEqual([]);
    } finally {
      cleanup(dir, home);
    }
  });

  it("--detect with nothing found writes no MCP config even with --write", () => {
    const { dir, home } = makeProject();
    try {
      const r = runCli(dir, home, ["--detect", "--mcp", "--write"]);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("No existing host setups detected");
      expect(existsSync(join(dir, ".cursor", "mcp.json"))).toBe(false);
      expect(existsSync(join(dir, ".mcp.json"))).toBe(false);
      expect(homeEntries(home)).toEqual([]);
    } finally {
      cleanup(dir, home);
    }
  });

  it("--detect with every host set up wires all of them but never HOME", () => {
    const { dir, home } = makeProject();
    try {
      writeProjectFile(dir, join(".cursor", "rules", "mine.mdc"), "# mine\n");
      writeProjectFile(dir, "CLAUDE.md", "# Mine\n");
      writeProjectFile(
        dir,
        join(".github", "copilot-instructions.md"),
        "# Mine\n",
      );
      writeProjectFile(dir, join(".windsurf", "rules", "mine.md"), "# mine\n");
      writeProjectFile(dir, join(".continue", "rules", "mine.md"), "# mine\n");
      writeProjectFile(dir, join(".clinerules", "mine.md"), "# mine\n");
      writeProjectFile(dir, join(".amazonq", "rules", "mine.md"), "# mine\n");
      writeProjectFile(dir, "AGENTS.md", "# Mine\n");
      writeProjectFile(dir, "GEMINI.md", "# Mine\n");
      const r = runCli(dir, home, ["--detect", "--mcp", "--write"]);
      expect(r.status).toBe(0);
      for (const evidence of [
        ".cursor/rules/mine.mdc",
        "CLAUDE.md",
        ".github/copilot-instructions.md",
        ".windsurf/rules/mine.md",
        ".continue/rules/mine.md",
        ".clinerules/mine.md",
        ".amazonq/rules/mine.md",
        "AGENTS.md",
        "GEMINI.md",
      ]) {
        expect(r.stdout).toContain(evidence);
      }
      for (const created of [
        join(".cursor", "rules", "codemap.mdc"),
        join(".cursor", "mcp.json"),
        ".mcp.json",
        join(".vscode", "mcp.json"),
        join(".continue", "mcpServers", "codemap-mcp.json"),
        join(".cline", "mcp.json"),
        join(".amazonq", "mcp.json"),
        join(".gemini", "settings.json"),
        join(".windsurf", "rules", "codemap.md"),
      ]) {
        expect(existsSync(join(dir, created))).toBe(true);
      }
      expect(homeEntries(home)).toEqual([]);
    } finally {
      cleanup(dir, home);
    }
  });

  it("--detect never detects the user-global Windsurf setup in HOME", () => {
    const { dir, home } = makeProject();
    try {
      writeProjectFile(home, WINDSURF_HOME, '{"mcpServers":{}}\n');
      const r = runCli(dir, home, ["--detect", "--mcp", "--write"]);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("No existing host setups detected");
      expect(readFileSync(join(home, WINDSURF_HOME), "utf-8")).toBe(
        '{"mcpServers":{}}\n',
      );
      expect(existsSync(join(dir, ".mcp.json"))).toBe(false);
    } finally {
      cleanup(dir, home);
    }
  });

  it("--detect does not count a host setup that only exists in HOME", () => {
    const { dir, home } = makeProject();
    try {
      writeProjectFile(home, join(".windsurf", "rules", "mine.md"), "# Mine\n");
      const r = runCli(dir, home, ["--detect"]);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("No existing host setups detected");
      expect(existsSync(join(dir, ".windsurf"))).toBe(false);
    } finally {
      cleanup(dir, home);
    }
  });

  it("--detect does not count files codemap itself wrote", () => {
    const { dir, home } = makeProject();
    try {
      writeProjectFile(
        dir,
        "CLAUDE.md",
        "<!-- codemap-pointer:begin -->\nplaceholder\n<!-- codemap-pointer:end -->\n",
      );
      mkdirSync(join(dir, ".cursor", "rules"), { recursive: true });
      symlinkSync(
        join("..", "..", ".agents", "rules", "codemap.md"),
        join(dir, ".cursor", "rules", "codemap.mdc"),
      );
      const r = runCli(dir, home, ["--detect"]);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("No existing host setups detected");
      expect(r.stdout).not.toContain("Detected Cursor");
      expect(readFileSync(join(dir, "CLAUDE.md"), "utf-8")).toBe(
        "<!-- codemap-pointer:begin -->\nplaceholder\n<!-- codemap-pointer:end -->\n",
      );
      expect(readdirSync(join(dir, ".cursor", "rules"))).toEqual([
        "codemap.mdc",
      ]);
      expect(homeEntries(home)).toEqual([]);
    } finally {
      cleanup(dir, home);
    }
  });

  it("--detect still finds a file with the user's own text after codemap added its section", () => {
    const { dir, home } = makeProject();
    try {
      writeFileSync(join(dir, "CLAUDE.md"), "# House rules\n", "utf-8");
      for (let run = 0; run < 2; run++) {
        const r = runCli(dir, home, ["--detect"]);
        expect(r.status).toBe(0);
        expect(r.stdout).toContain("Detected Claude Code — CLAUDE.md");
      }
    } finally {
      cleanup(dir, home);
    }
  });

  it("--detect names and skips Cline when .clinerules is a file", () => {
    const { dir, home } = makeProject();
    try {
      writeFileSync(join(dir, ".clinerules"), "Use tabs.\n", "utf-8");
      mkdirSync(join(dir, ".cursor"));
      writeFileSync(join(dir, ".cursor", "settings.json"), "{}", "utf-8");
      const r = runCli(dir, home, ["--detect"]);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toContain("Skipped Cline — .clinerules is a file");
      expect(r.stdout).toContain("Detected Cursor");
      expect(readFileSync(join(dir, ".clinerules"), "utf-8")).toBe(
        "Use tabs.\n",
      );
    } finally {
      cleanup(dir, home);
    }
  });

  it("--detect ignores a folder that holds only .DS_Store", () => {
    const { dir, home } = makeProject();
    try {
      mkdirSync(join(dir, ".cursor"));
      writeFileSync(join(dir, ".cursor", ".DS_Store"), "x", "utf-8");
      const r = runCli(dir, home, ["--detect"]);
      expect(r.stdout).toContain("No existing host setups detected");
    } finally {
      cleanup(dir, home);
    }
  });

  it("--detect combines with --dir", () => {
    const { dir, home } = makeProject();
    try {
      mkdirSync(join(dir, "sub"), { recursive: true });
      writeProjectFile(
        join(dir, "sub"),
        join(".cursor", "rules", "mine.mdc"),
        "# mine\n",
      );
      const r = runCli(dir, home, ["--detect", "--dir", "sub"]);
      expect(r.status).toBe(0);
      expect(
        existsSync(join(dir, "sub", ".cursor", "rules", "codemap.mdc")),
      ).toBe(true);
      expect(existsSync(join(dir, ".agents"))).toBe(false);
      expect(existsSync(join(dir, ".cursor"))).toBe(false);
      expect(homeEntries(home)).toEqual([]);
    } finally {
      cleanup(dir, home);
    }
  });

  it("--detect is refused with --agent, --targets, --all and --interactive", () => {
    const { dir, home } = makeProject();
    try {
      for (const args of [
        ["--detect", "--agent", "cursor"],
        ["--detect", "--targets", "cursor"],
        ["--detect", "--all"],
        ["--detect", "--interactive"],
      ]) {
        const r = runCli(dir, home, args);
        expect(r.status).toBe(1);
        expect(r.stderr).toContain("--detect cannot be combined");
      }
      expect(existsSync(join(dir, ".agents"))).toBe(false);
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
