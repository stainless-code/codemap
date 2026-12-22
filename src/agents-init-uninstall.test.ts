import { describe, expect, it, it as anyIt } from "bun:test";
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

import { runAgentsInitUninstall } from "./agents-init-uninstall";
import { installCleanGitEnv } from "./test/clean-git-env";

installCleanGitEnv();

const isWindows = process.platform === "win32";
const itUnix = isWindows ? anyIt.skip : anyIt;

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

function gitInit(dir: string): void {
  spawnSync("git", ["init", "-q"], { cwd: dir, encoding: "utf-8" });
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
    gitInit(p.dir);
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
    if (!isWindows) {
      expect(
        statSync(join(p.dir, ".git", "hooks", "post-commit")).mode & 0o777,
      ).toBe(0o755);
    }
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
      gitInit(p.dir);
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
      expect(r.stdout).toContain("shared .agents/ files and git hooks");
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
      expect(unscoped.stdout).toContain("~/.codeium/windsurf/mcp_config.json");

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

  it("never follows a linked folder at any level, for any file kind", () => {
    const marker = "<!-- codemap-init:managed -->\n";
    const cases: {
      name: string;
      link: (dir: string, out: string) => void;
      sentinels: string[];
      args: string[];
    }[] = [
      {
        name: "skills/codemap link",
        args: ["--uninstall"],
        sentinels: ["SKILL.md"],
        link: (dir, out) => {
          writeFile(out, "SKILL.md", `${marker}keep skill\n`);
          mkdirSync(join(dir, ".agents", "skills"), { recursive: true });
          symlinkSync(out, join(dir, ".agents", "skills", "codemap"), "dir");
        },
      },
      {
        name: ".agents link",
        args: ["--uninstall"],
        sentinels: ["rules/codemap.md", "skills/codemap/SKILL.md"],
        link: (dir, out) => {
          writeFile(out, "rules/codemap.md", `${marker}keep rule\n`);
          writeFile(out, "skills/codemap/SKILL.md", `${marker}keep skill\n`);
          symlinkSync(out, join(dir, ".agents"), "dir");
        },
      },
      {
        name: ".cursor link",
        args: ["--uninstall"],
        sentinels: ["rules/codemap.mdc", "mcp.json"],
        link: (dir, out) => {
          writeFile(out, "rules/codemap.mdc", `${marker}keep rule\n`);
          writeFile(
            out,
            "mcp.json",
            stableJson({
              mcpServers: {
                codemap: {
                  command: "npx",
                  args: ["@stainless-code/codemap@latest", "mcp"],
                },
              },
            }),
          );
          symlinkSync(out, join(dir, ".cursor"), "dir");
        },
      },
      {
        name: ".cursor/rules link",
        args: ["--uninstall"],
        sentinels: ["codemap.mdc"],
        link: (dir, out) => {
          writeFile(out, "codemap.mdc", `${marker}keep rule\n`);
          mkdirSync(join(dir, ".cursor"), { recursive: true });
          symlinkSync(out, join(dir, ".cursor", "rules"), "dir");
        },
      },
      {
        name: ".github link",
        args: ["--uninstall"],
        sentinels: ["copilot-instructions.md"],
        link: (dir, out) => {
          writeFile(
            out,
            "copilot-instructions.md",
            "<!-- codemap-pointer:begin -->\nx\n<!-- codemap-pointer:end -->\n",
          );
          symlinkSync(out, join(dir, ".github"), "dir");
        },
      },
      {
        name: ".claude link",
        args: ["--agent", "claude-code", "--uninstall"],
        sentinels: ["settings.json"],
        link: (dir, out) => {
          writeFile(
            out,
            "settings.json",
            stableJson({
              permissions: { allow: ["mcp__codemap__*"] },
            }),
          );
          symlinkSync(out, join(dir, ".claude"), "dir");
        },
      },
      {
        name: ".git/hooks link",
        args: ["--uninstall"],
        sentinels: ["post-commit"],
        link: (dir, out) => {
          writeFile(
            out,
            "post-commit",
            "#!/bin/sh\n# CODEMAP_HOOK_BEGIN\n( codemap >/dev/null 2>&1 & )\n# CODEMAP_HOOK_END\n",
          );
          mkdirSync(join(dir, ".git"), { recursive: true });
          gitInit(dir);
          rmSync(join(dir, ".git", "hooks"), {
            recursive: true,
            force: true,
          });
          symlinkSync(out, join(dir, ".git", "hooks"), "dir");
        },
      },
    ];
    for (const c of cases) {
      const p = makeProject();
      try {
        const out = join(p.home, "outside");
        mkdirSync(out, { recursive: true });
        c.link(p.dir, out);
        const before = new Map(
          c.sentinels.map((s) => [s, readFileSync(join(out, s), "utf-8")]),
        );
        const r = runCli(p.dir, p.home, c.args);
        expect(r.status, `${c.name}: ${r.stderr}`).toBe(0);
        expect(r.stdout, c.name).toContain("Kept");
        for (const s of c.sentinels) {
          expect(readFileSync(join(out, s), "utf-8"), `${c.name} ${s}`).toBe(
            before.get(s) ?? "<missing>",
          );
        }
      } finally {
        cleanup(p);
      }
    }
  });

  it("install twice then uninstall preserves text around a mid-file section", () => {
    const p = makeProject();
    try {
      const original =
        "Top\r\n\r\n\r\n<!-- codemap-pointer:begin -->\r\nstale\r\n<!-- codemap-pointer:end -->\r\nBottom\r\n\r\n\r\n";
      writeFile(p.dir, "CLAUDE.md", original);
      for (let i = 0; i < 2; i++) {
        const inst = runCli(p.dir, p.home, ["--agent", "claude-code"]);
        expect(inst.status, inst.stderr).toBe(0);
      }
      const installed = readFileSync(join(p.dir, "CLAUDE.md"), "utf-8");
      expect(installed.startsWith("Top\r\n\r\n\r\n<!--")).toBe(true);
      expect(installed).toContain("<!-- codemap-pointer:end -->\r\nBottom");
      expect(installed.endsWith("Bottom\r\n\r\n\r\n")).toBe(true);
      const gone = runCli(p.dir, p.home, [
        "--agent",
        "claude-code",
        "--uninstall",
      ]);
      expect(gone.status, gone.stderr).toBe(0);
      expect(readFileSync(join(p.dir, "CLAUDE.md"), "utf-8")).toBe(
        "Top\r\n\r\n\r\nBottom\r\n\r\n\r\n",
      );
    } finally {
      cleanup(p);
    }
  });

  it("keeps empty or blank pointer and hook files the user had first", () => {
    const p = makeProject();
    try {
      gitInit(p.dir);
      writeFile(p.dir, "CLAUDE.md", "");
      writeFile(p.dir, "AGENTS.md", "\n\n");
      writeFile(p.dir, ".git/hooks/post-commit", "\n");
      writeFile(p.dir, ".git/hooks/post-merge", "#!/bin/sh\n");
      const installed = runCli(p.dir, p.home, [
        "--targets",
        "claude-md,agents-md",
        "--git-hooks",
      ]);
      expect(installed.status, installed.stderr).toBe(0);
      const removed = runCli(p.dir, p.home, ["--uninstall"]);
      expect(removed.status, removed.stderr).toBe(0);
      expect(existsSync(join(p.dir, "CLAUDE.md"))).toBe(true);
      expect(readFileSync(join(p.dir, "AGENTS.md"), "utf-8")).toBe("\n\n");
      expect(
        readFileSync(join(p.dir, ".git", "hooks", "post-commit"), "utf-8"),
      ).toBe("\n");
      expect(
        readFileSync(join(p.dir, ".git", "hooks", "post-merge"), "utf-8"),
      ).toBe("#!/bin/sh\n");
    } finally {
      cleanup(p);
    }
  });

  it("hooks invert install exactly; a stray end marker is kept, not removed", () => {
    const p = makeProject();
    try {
      gitInit(p.dir);
      writeFile(p.dir, ".git/hooks/post-commit", "echo mine\n\n\n");
      chmodSync(join(p.dir, ".git", "hooks", "post-commit"), 0o755);
      const installed = runCli(p.dir, p.home, ["--git-hooks"]);
      expect(installed.status, installed.stderr).toBe(0);
      const stray =
        "# CODEMAP_HOOK_END\necho x\n# CODEMAP_HOOK_BEGIN\n( codemap >/dev/null 2>&1 & )\n# CODEMAP_HOOK_END\n";
      writeFile(p.dir, ".git/hooks/post-checkout", stray);
      const removed = runCli(p.dir, p.home, ["--uninstall"]);
      expect(removed.status).toBe(1);
      expect(
        readFileSync(join(p.dir, ".git", "hooks", "post-commit"), "utf-8"),
      ).toBe("echo mine\n\n\n");
      expect(
        readFileSync(join(p.dir, ".git", "hooks", "post-checkout"), "utf-8"),
      ).toBe(stray);
      expect(removed.stdout).toContain(
        "Kept .git/hooks/post-checkout — its codemap block markers are broken (end marker before begin)",
      );
      expect(removed.stdout).not.toContain(
        "Removed codemap block from .git/hooks/post-checkout",
      );
    } finally {
      cleanup(p);
    }
  });

  it("a hook with only an end marker is a failed step and stays unchanged", () => {
    const p = makeProject();
    try {
      gitInit(p.dir);
      const original = "echo mine\n# CODEMAP_HOOK_END\n";
      writeFile(p.dir, ".git/hooks/post-commit", original);
      const r = runCli(p.dir, p.home, ["--uninstall"]);
      expect(r.status).toBe(1);
      expect(
        readFileSync(join(p.dir, ".git", "hooks", "post-commit"), "utf-8"),
      ).toBe(original);
      expect(r.stdout).toContain(
        "Kept .git/hooks/post-commit — its codemap block markers are broken (end marker before begin)",
      );
    } finally {
      cleanup(p);
    }
  });

  it("removes a --mcp-invocation global entry (plain codemap command)", () => {
    const p = makeProject();
    try {
      writeFile(
        p.dir,
        ".mcp.json",
        `${JSON.stringify(
          {
            mcpServers: {
              codemap: { command: "codemap", args: ["mcp", "--watch"] },
              foreign: { command: "other", args: [] },
            },
          },
          null,
          2,
        )}\n`,
      );
      const r = runCli(p.dir, p.home, ["--uninstall"]);
      expect(r.status, r.stderr).toBe(0);
      const parsed = JSON.parse(
        readFileSync(join(p.dir, ".mcp.json"), "utf-8"),
      ) as {
        mcpServers: Record<string, unknown>;
      };
      expect(parsed.mcpServers.codemap).toBeUndefined();
      expect(parsed.mcpServers.foreign).toBeDefined();
    } finally {
      cleanup(p);
    }
  });

  it("keeps the Claude permission while the .mcp.json codemap entry stays", () => {
    const cases = [
      { badJson: false, hasPerm: true, status: 0 },
      { badJson: true, hasPerm: true, status: 1 },
      { badJson: false, hasPerm: false, status: 0 },
    ];
    for (const c of cases) {
      const p = makeProject();
      try {
        const settings = stableJson(
          c.hasPerm
            ? { permissions: { allow: ["mcp__codemap__*"] } }
            : { model: "x" },
        );
        writeFile(
          p.dir,
          ".mcp.json",
          c.badJson
            ? "{oops\n"
            : stableJson({
                mcpServers: {
                  codemap: {
                    command: "node",
                    args: ["/work/codemap-notes/server.js"],
                  },
                },
              }),
        );
        writeFile(p.dir, ".claude/settings.json", settings);
        const r = runCli(p.dir, p.home, [
          "--agent",
          "claude-code",
          "--uninstall",
        ]);
        expect(r.status).toBe(c.status);
        expect(
          readFileSync(join(p.dir, ".claude", "settings.json"), "utf-8"),
        ).toBe(settings);
        if (c.hasPerm) {
          expect(`${r.stdout}${r.stderr}`).toContain(
            "Kept .claude/settings.json",
          );
          expect(`${r.stdout}${r.stderr}`).toContain(
            "entry in .mcp.json was not removed",
          );
        } else {
          expect(`${r.stdout}${r.stderr}`).not.toContain(
            "Kept .claude/settings.json",
          );
        }
      } finally {
        cleanup(p);
      }
    }
  });

  it("markers count only on their own line", () => {
    const p = makeProject();
    try {
      const rule = "See <!-- codemap-init:managed --> in our docs.\n";
      const mirror = "Quoting <!-- codemap-init:managed --> here.\n";
      const pointer =
        "Notes <!-- codemap-pointer:begin --> inline\n<!-- codemap-pointer:end -->\nmore\n";
      writeFile(p.dir, ".agents/rules/codemap.md", rule);
      writeFile(p.dir, ".cursor/rules/codemap.mdc", mirror);
      writeFile(p.dir, "CLAUDE.md", pointer);
      writeFile(
        p.dir,
        ".agents/skills/codemap/SKILL.md",
        "  <!-- codemap-init:managed -->  \nuser edited\n",
      );
      const r = runCli(p.dir, p.home, ["--uninstall"]);
      expect(r.status).toBe(1);
      expect(`${r.stdout}${r.stderr}`).toContain("Kept CLAUDE.md");
      expect(`${r.stdout}${r.stderr}`).toContain("broken");
      expect(
        readFileSync(join(p.dir, ".agents", "rules", "codemap.md"), "utf-8"),
      ).toBe(rule);
      expect(
        readFileSync(join(p.dir, ".cursor", "rules", "codemap.mdc"), "utf-8"),
      ).toBe(mirror);
      expect(readFileSync(join(p.dir, "CLAUDE.md"), "utf-8")).toBe(pointer);
      expect(
        existsSync(join(p.dir, ".agents", "skills", "codemap", "SKILL.md")),
      ).toBe(false);
    } finally {
      cleanup(p);
    }
  });

  itUnix("an unreadable folder is a failed step, not absent", () => {
    const p = makeProject();
    try {
      const installed = runCli(p.dir, p.home, ["--agent", "claude-code"]);
      expect(installed.status, installed.stderr).toBe(0);
      writeFile(
        p.dir,
        ".cursor/rules/codemap.mdc",
        "<!-- codemap-init:managed -->\n",
      );
      chmodSync(join(p.dir, ".cursor", "rules"), 0o000);
      try {
        const r = runCli(p.dir, p.home, [
          "--agent",
          "cursor,claude-code",
          "--uninstall",
        ]);
        expect(r.status).toBe(1);
        expect(`${r.stdout}${r.stderr}`).toContain(".cursor/rules/codemap.mdc");
        expect(existsSync(join(p.dir, "CLAUDE.md"))).toBe(false);
      } finally {
        chmodSync(join(p.dir, ".cursor", "rules"), 0o755);
      }
    } finally {
      cleanup(p);
    }
  });

  it("normalises --dir before the linked-folder check", () => {
    for (const suffix of ["", "/", "/../sub", "//"]) {
      const p = makeProject();
      try {
        const out = join(p.home, "outside");
        writeFile(out, "SKILL.md", "<!-- codemap-init:managed -->\nkeep\n");
        const sub = join(p.dir, "sub");
        mkdirSync(join(sub, ".agents", "skills"), { recursive: true });
        symlinkSync(out, join(sub, ".agents", "skills", "codemap"), "dir");
        const r = runCli(p.dir, p.home, [
          "--dir",
          `${join(p.dir, "sub")}${suffix}`,
          "--uninstall",
        ]);
        expect(r.status, `${suffix}: ${r.stderr}`).toBe(0);
        expect(r.stdout, suffix).toContain("Kept");
        expect(readFileSync(join(out, "SKILL.md"), "utf-8"), suffix).toContain(
          "keep",
        );
      } finally {
        cleanup(p);
      }
    }
  });

  it("broken codemap markers: install and uninstall leave the file, uninstall fails", () => {
    const b = "<!-- codemap-pointer:begin -->";
    const e = "<!-- codemap-pointer:end -->";
    const variants = [
      `Mine\n${b}\nopen\n`,
      `Mine\n${b}\nx\n${b}\ny\n${e}\n`,
      `Mine\n${e}\n`,
    ];
    for (const content of variants) {
      const p = makeProject();
      try {
        writeFile(p.dir, "CLAUDE.md", content);
        const inst = runCli(p.dir, p.home, ["--agent", "claude-code"]);
        expect(inst.status, inst.stderr).toBe(0);
        expect(readFileSync(join(p.dir, "CLAUDE.md"), "utf-8")).toBe(content);
        const r = runCli(p.dir, p.home, [
          "--agent",
          "claude-code",
          "--uninstall",
        ]);
        expect(r.status).toBe(1);
        expect(`${r.stdout}${r.stderr}`).toContain("Kept CLAUDE.md");
        expect(`${r.stdout}${r.stderr}`).toContain("broken");
        expect(readFileSync(join(p.dir, "CLAUDE.md"), "utf-8")).toBe(content);
      } finally {
        cleanup(p);
      }
    }
  });

  it("recognises sections after a BOM or with indented markers; legacy file with a marker stays", () => {
    const p = makeProject();
    try {
      const b = "<!-- codemap-pointer:begin -->";
      const e = "<!-- codemap-pointer:end -->";
      writeFile(p.dir, "CLAUDE.md", `\uFEFF${b}\nstale\n${e}\nAfter\n`);
      writeFile(p.dir, "AGENTS.md", `Top\n  ${b}  \nstale\n\t${e}\nBottom\n`);
      const legacy = `# Legacy pointer\n\nUse https://github.com/stainless-code/codemap and \`.agents/skills/codemap\` and \`codemap query\` for structure. ${"x".repeat(90)}\n${e}\n`;
      writeFile(p.dir, "GEMINI.md", legacy);
      const inst = runCli(p.dir, p.home, ["--all"]);
      expect(inst.status, inst.stderr).toBe(0);
      const claudeInstalled = readFileSync(join(p.dir, "CLAUDE.md"), "utf-8");
      expect(claudeInstalled.startsWith("\uFEFF")).toBe(true);
      expect(claudeInstalled).not.toContain("stale");
      expect(claudeInstalled).toContain("After");
      expect(readFileSync(join(p.dir, "AGENTS.md"), "utf-8")).toContain(
        "Top\n",
      );
      expect(readFileSync(join(p.dir, "AGENTS.md"), "utf-8")).toContain(
        "Bottom",
      );
      expect(readFileSync(join(p.dir, "GEMINI.md"), "utf-8")).toBe(legacy);
      const r = runCli(p.dir, p.home, ["--uninstall"]);
      expect(r.status).toBe(1);
      expect(`${r.stdout}${r.stderr}`).toContain("Kept GEMINI.md");
      expect(readFileSync(join(p.dir, "CLAUDE.md"), "utf-8")).toBe(
        "\uFEFFAfter\n",
      );
      expect(readFileSync(join(p.dir, "AGENTS.md"), "utf-8")).toBe(
        "Top\nBottom\n",
      );
      expect(readFileSync(join(p.dir, "GEMINI.md"), "utf-8")).toBe(legacy);
    } finally {
      cleanup(p);
    }
  });

  itUnix("one unreadable tool folder does not stop the other tools", () => {
    const p = makeProject();
    try {
      const installed = runCli(p.dir, p.home, ["--all", "--force"]);
      expect(installed.status, installed.stderr).toBe(0);
      chmodSync(join(p.dir, ".cursor", "rules"), 0o000);
      try {
        const r = runCli(p.dir, p.home, ["--uninstall"]);
        expect(r.status).toBe(1);
        expect(`${r.stdout}${r.stderr}`).toContain(".cursor/rules/codemap.mdc");
        expect(() =>
          lstatSync(join(p.dir, ".windsurf", "rules", "codemap.md")),
        ).toThrow();
        expect(existsSync(join(p.dir, "CLAUDE.md"))).toBe(false);
      } finally {
        chmodSync(join(p.dir, ".cursor", "rules"), 0o755);
      }
    } finally {
      cleanup(p);
    }
  });

  it("no Windsurf hint for an entry codemap did not write", () => {
    const p = makeProject();
    try {
      const rel = join(".codeium", "windsurf", "mcp_config.json");
      const original = stableJson({
        mcpServers: {
          codemap: {
            command: "node",
            args: ["/work/codemap-notes/server.js"],
          },
        },
      });
      writeFile(p.home, rel, original);
      const r = runCli(p.dir, p.home, ["--uninstall"]);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).not.toContain("~/.codeium/windsurf/mcp_config.json");
      expect(readFileSync(join(p.home, rel), "utf-8")).toBe(original);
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
        ["--uninstall", "--link-mode", "copy"],
        ["--uninstall", "--agent", "cursor", "--link-mode", "copy"],
      ]) {
        const r = runCli(p.dir, p.home, args);
        expect(r.status).toBe(1);
        expect(r.stderr).toContain("--uninstall cannot be combined");
      }
      expect(existsSync(join(p.dir, ".agents"))).toBe(false);
      for (const args of [["--uninstall", "--detect"]]) {
        const r = runCli(p.dir, p.home, args);
        expect(r.status).toBe(1);
        expect(r.stderr).toContain("--uninstall cannot be combined");
      }
      const plain = runCli(p.dir, p.home, ["--uninstall"]);
      expect(plain.status, plain.stderr).toBe(0);
      expect(plain.stdout).toContain("Nothing to remove");
      expect(plain.stdout).not.toContain("Windsurf");
    } finally {
      cleanup(p);
    }
  });

  it("a linked hook file is named and skipped; the other hooks are still cleaned", () => {
    const p = makeProject();
    const outside = mkdtempSync(join(tmpdir(), "codemap-hooklink-"));
    try {
      gitInit(p.dir);
      const installed = runCli(p.dir, p.home, ["--git-hooks"]);
      expect(installed.status, installed.stderr).toBe(0);
      const outsideHook = join(outside, "post-commit");
      const block = readFileSync(
        join(p.dir, ".git", "hooks", "post-commit"),
        "utf-8",
      );
      writeFileSync(outsideHook, block, "utf-8");
      rmSync(join(p.dir, ".git", "hooks", "post-commit"));
      symlinkSync(outsideHook, join(p.dir, ".git", "hooks", "post-commit"));
      const r = runCli(p.dir, p.home, ["--uninstall"]);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toContain("Kept .git/hooks/post-commit");
      expect(r.stdout).toContain("it is a link");
      expect(readFileSync(outsideHook, "utf-8")).toBe(block);
      expect(existsSync(join(p.dir, ".git", "hooks", "post-merge"))).toBe(
        false,
      );
      expect(existsSync(join(p.dir, ".git", "hooks", "post-checkout"))).toBe(
        false,
      );
    } finally {
      cleanup(p);
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("a git failure while looking up hooks is named and fails the run", () => {
    const p = makeProject();
    const emptyBin = mkdtempSync(join(tmpdir(), "codemap-nogit-"));
    try {
      gitInit(p.dir);
      const lines: string[] = [];
      const originalLog = console.log;
      const originalPath = process.env.PATH;
      console.log = (...args: unknown[]) => {
        lines.push(args.map(String).join(" "));
      };
      process.env.PATH = emptyBin;
      let ok: boolean;
      try {
        ok = runAgentsInitUninstall({
          projectRoot: p.dir,
          homeDir: p.home,
        });
      } finally {
        console.log = originalLog;
        process.env.PATH = originalPath;
      }
      expect(ok).toBe(false);
      expect(lines.join("\n")).toContain(
        "could not look up the git hooks folder",
      );
      expect(lines.join("\n")).not.toContain("Nothing to remove");
    } finally {
      cleanup(p);
      rmSync(emptyBin, { recursive: true, force: true });
    }
  });

  it("--dir naming a missing folder is an error, not 'nothing to remove'", () => {
    const p = makeProject();
    try {
      const r = runCli(p.dir, p.home, [
        "--dir",
        join(p.dir, "missing"),
        "--uninstall",
      ]);
      expect(r.status).toBe(1);
      expect(r.stdout).toContain("does not name an existing folder");
      expect(r.stdout).not.toContain("Nothing to remove");
    } finally {
      cleanup(p);
    }
  });

  it("a pointer file holding only codemap's section behind a BOM is deleted", () => {
    const p = makeProject();
    try {
      const b = "<!-- codemap-pointer:begin -->";
      const e = "<!-- codemap-pointer:end -->";
      writeFile(p.dir, "CLAUDE.md", `\uFEFF${b}\nstale\n${e}\n`);
      const r = runCli(p.dir, p.home, ["--uninstall"]);
      expect(r.status, r.stderr).toBe(0);
      expect(existsSync(join(p.dir, "CLAUDE.md"))).toBe(false);
    } finally {
      cleanup(p);
    }
  });

  it("an old unmarked pointer file codemap wrote is deleted; user text stays", () => {
    const p = makeProject();
    try {
      const legacy =
        "# Codemap\n\n" +
        "This project uses [Codemap](https://github.com/stainless-code/codemap) — a structural SQLite index for AI agents.\n\n" +
        "- **Skill:** `.agents/skills/codemap/SKILL.md`\n" +
        '- **CLI:** `codemap query "SELECT …" for SQL`\n' +
        "- **Rules:** `.agents/rules/`\n";
      writeFile(p.dir, "GEMINI.md", legacy);
      writeFile(p.dir, "AGENTS.md", "# Team notes\n\nOur own onboarding.\n");
      const r = runCli(p.dir, p.home, ["--uninstall"]);
      expect(r.status, r.stderr).toBe(0);
      expect(existsSync(join(p.dir, "GEMINI.md"))).toBe(false);
      expect(readFileSync(join(p.dir, "AGENTS.md"), "utf-8")).toBe(
        "# Team notes\n\nOur own onboarding.\n",
      );
    } finally {
      cleanup(p);
    }
  });

  it("a declared-range codemap entry (@^1.2.3) is recognised as codemap's and removed", () => {
    const p = makeProject();
    try {
      writeFile(
        p.dir,
        ".mcp.json",
        stableJson({
          mcpServers: {
            codemap: {
              command: "npx",
              args: ["@stainless-code/codemap@^1.2.3", "mcp", "--watch"],
            },
            other: { command: "other", args: [] },
          },
        }),
      );
      const r = runCli(p.dir, p.home, ["--uninstall"]);
      expect(r.status, r.stderr).toBe(0);
      const after = readFileSync(join(p.dir, ".mcp.json"), "utf-8");
      expect(after).not.toContain("@stainless-code/codemap");
      expect(after).toContain('"other"');
    } finally {
      cleanup(p);
    }
  });
});
