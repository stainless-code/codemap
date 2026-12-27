import { describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

import oldSetup from "../../fixtures/agents-init-0.15.json" with { type: "json" };
import { writeProjectFiles } from "../test-helpers/git-repo";
import { tempDirs } from "../test-helpers/temp-dirs";
import { treeFiles } from "../test-helpers/tree-files";
import { canCreateSymlinks } from "../test/symlink-capable";
import { CODEMAP_VERSION } from "../version";

type Files = Record<string, string>;

const makeDir = tempDirs();
const repo = resolve(import.meta.dir, "../..");
const home = makeDir("codemap-agents-home-");
const SHARED = ".agents/skills/codemap/SKILL.md";
const CLAUDE = ".claude/skills/codemap/SKILL.md";
const RECEIPT = ".codemap-managed";
const starter = readFileSync(join(repo, "templates/starter-skill.md"), "utf8");

function project(files: Files = {}): string {
  const root = realpathSync(makeDir("codemap-agents-"));
  writeProjectFiles(root, files);
  return root;
}

function agents(root: string, ...args: string[]) {
  const { exitCode, stdout, stderr } = Bun.spawnSync(
    [process.execPath, join(repo, "src/index.ts"), "agents", ...args],
    {
      cwd: root,
      stdin: "ignore",
      env: {
        ...process.env,
        CODEMAP_ROOT: "",
        HOME: home,
        USERPROFILE: home,
        BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
      },
    },
  );
  return { code: exitCode, out: `${stdout}`, err: `${stderr}` };
}

const read = (root: string, path: string) =>
  readFileSync(join(root, path), "utf8");
const entryIn = (root: string, path: string) =>
  JSON.parse(read(root, path)).mcpServers.codemap;

const TOOLS = [
  "claude-code",
  "cursor",
  "copilot",
  "gemini",
  "codex",
  "agents-md",
];

const OWN_FILES: Files = {
  "package.json": '{"name": "p"}\n',
  "AGENTS.md": "# Agents\n\nBe nice.\n",
  "CLAUDE.md": "No line break at the end",
  "GEMINI.md": "",
  ".agents/skills/own/SKILL.md": "own\n",
  ".claude/skills/own/SKILL.md": "own\n",
  ".mcp.json": '{\n  "mcpServers": {}\n}\n',
  ".cursor/mcp.json": '{\n\t"mcpServers": {\n\t\t"own": {"url": "u"}\n\t}\n}',
  ".gemini/settings.json": '{\n  // mine\n  "theme": "dark", // note\n}\n',
  ".codex/config.toml": 'model = "x"\n',
};

function withLineEnds(files: Files, eol: string): Files {
  return Object.fromEntries(
    Object.entries(files).map(([path, text]) => [
      path,
      text.replaceAll("\n", eol),
    ]),
  );
}

describe("codemap agents install", () => {
  it("writes one small skill to the shared folder and nothing else", () => {
    const root = project();
    const { code, out, err } = agents(root, "install");
    expect({ code, err }).toEqual({ code: 0, err: "" });
    expect(out).toBe(`  wrote        ${SHARED}\n`);
    expect(Object.keys(treeFiles(root))).toEqual([
      ".agents/skills/codemap/.codemap-managed",
      SHARED,
    ]);
    expect(read(root, SHARED)).toBe(starter);
    expect(starter).toContain("codemap skill");
    expect(Buffer.byteLength(starter)).toBeLessThan(1536);
    expect(agents(root, "install").out).toBe(`  up to date   ${SHARED}\n`);
  });

  it("says when Claude Code is set up, which doesn't read the shared folder", () => {
    const root = project({ "CLAUDE.md": "x\n" });
    const { out } = agents(root, "install");
    expect(out).toContain("codemap agents install --agent claude-code");
    expect(existsSync(join(root, ".claude"))).toBe(false);
  });

  it("--detect adds the tools that are set up", () => {
    const root = project({ "CLAUDE.md": "x\n", ".cursor/rules/a.mdc": "" });
    agents(root, "install", "--detect", "--mcp");
    expect(
      Object.keys(treeFiles(root)).filter((p) => !p.includes(RECEIPT)),
    ).toEqual([
      SHARED,
      CLAUDE,
      ".cursor/mcp.json",
      ".cursor/rules/a.mdc",
      ".mcp.json",
      "CLAUDE.md",
    ]);
  });

  it("--agent writes exactly there", () => {
    const root = project();
    agents(root, "install", "--agent", "claude-code");
    expect(read(root, CLAUDE)).toBe(starter);
    expect(existsSync(join(root, ".agents"))).toBe(false);
  });

  it("--dir writes into that folder, also outside of the project", () => {
    const root = project();
    const skills = join(makeDir("codemap-agents-user-"), "skills");
    expect(agents(root, "install", "--dir", skills).code).toBe(0);
    expect(readFileSync(join(skills, "codemap/SKILL.md"), "utf8")).toBe(
      starter,
    );
    expect(treeFiles(root)).toEqual({});
    expect(agents(root, "status").code).toBe(1);
    expect(agents(root, "status", "--dir", skills).code).toBe(0);
    expect(agents(root, "uninstall", "--dir", skills).code).toBe(0);
    expect(existsSync(join(skills, "codemap"))).toBe(false);
  });

  it("--mcp writes the entry each tool expects", () => {
    const root = project({
      "package.json":
        '{"devDependencies": {"@stainless-code/codemap": "1.0.0"}}',
      "node_modules/@stainless-code/codemap/package.json": "{}",
      "pnpm-lock.yaml": "",
    });
    const { out } = agents(root, "install", "--agent", TOOLS.join(), "--mcp");
    const run = { command: "pnpm", args: ["exec", "codemap", "mcp"] };
    const inFolder = [...run.args, "--root", "${workspaceFolder}"];
    expect(entryIn(root, ".mcp.json")).toEqual({ type: "stdio", ...run });
    expect(entryIn(root, ".gemini/settings.json")).toEqual(run);
    expect(entryIn(root, ".cursor/mcp.json")).toEqual({
      type: "stdio",
      command: "pnpm",
      args: inFolder,
    });
    expect(out).toContain(
      '.codex/config.toml\n\n[mcp_servers.codemap]\ncommand = "pnpm"\nargs = ["exec","codemap","mcp"]\n',
    );
    expect(existsSync(join(root, ".codex"))).toBe(false);
  });

  it("starts `codemap` itself where there is no package.json", () => {
    const root = project();
    agents(root, "install", "--agent", "gemini", "--mcp");
    expect(entryIn(root, ".gemini/settings.json")).toEqual({
      command: "codemap",
      args: ["mcp"],
    });
  });

  it("--print shows the entries and writes nothing", () => {
    const root = project();
    const args = ["install", "--agent", "copilot,claude-code", "--mcp"];
    const { code, out } = agents(root, ...args, "--print");
    expect(code).toBe(0);
    expect(out.match(/mcpServers/g)).toHaveLength(1);
    expect(treeFiles(root)).toEqual({});
  });

  it.each([[["--mcp"]], [["--mcp", "--print"]]])(
    "says that agents-md gets no MCP entry with %j",
    (flags) => {
      const { code, out } = agents(
        project(),
        "install",
        "--agent",
        "agents-md",
        ...flags,
      );
      expect(code).toBe(0);
      expect(out).toContain("agents-md gets no MCP entry");
    },
  );

  it("says that --detect --mcp found no tool", () => {
    const { out } = agents(project(), "install", "--detect", "--mcp");
    expect(out).toContain("No tool is set up here");
  });

  it("leaves alone what it didn't write", () => {
    const files = {
      [SHARED]: "my own codemap skill\n",
      ".mcp.json": '{"mcpServers": {"codemap": {"command": "mine"}}}',
    };
    const root = project(files);
    const { code, out } = agents(
      root,
      "install",
      "--agent",
      "copilot",
      "--mcp",
    );
    expect(code).toBe(1);
    expect(out).toContain(`kept         ${SHARED}: `);
    expect(out).toContain("kept         .mcp.json: ");
    expect(treeFiles(root)).toEqual(files);
    expect(agents(root, "uninstall").code).toBe(1);
    expect(treeFiles(root)).toEqual(files);
  });

  it.each([
    ["{ broken", "invalid JSON"],
    ['{"mcpServers": []}', "expected an object"],
  ])("leaves %j alone and says why", (text, reason) => {
    const root = project({ ".mcp.json": text });
    const { code, out } = agents(
      root,
      "install",
      "--agent",
      "claude-code",
      "--mcp",
    );
    expect(code).toBe(1);
    expect(out).toContain(reason);
    expect(read(root, ".mcp.json")).toBe(text);
    expect(read(root, CLAUDE)).toBe(starter);
  });

  it("writes the line ends that the file has", () => {
    const root = project(withLineEnds(OWN_FILES, "\r\n"));
    agents(root, "install", "--agent", "claude-code,agents-md", "--mcp");
    for (const path of ["AGENTS.md", ".mcp.json"]) {
      expect(read(root, path)).toContain("codemap");
      expect(read(root, path)).not.toMatch(/[^\r]\n/);
    }
  });

  it("leaves a file alone that isn't UTF-8", () => {
    const root = project();
    const latin1 = Buffer.from("caf\u00e9\n", "latin1");
    writeFileSync(join(root, "AGENTS.md"), latin1);
    expect(agents(root, "install", "--agent", "agents-md").code).toBe(1);
    expect(readFileSync(join(root, "AGENTS.md")).equals(latin1)).toBe(true);
  });

  it.each([
    [["install", "--mcp"], "--detect"],
    [["install", "--print", "--detect"], "--mcp"],
    [["install", "--dir", "x", "--mcp"], "--dir"],
    [["install", "--dir", "~/skills"], "--dir"],
    [["install", "--agent", "nope"], "claude-code, cursor"],
    [["install", "--force"], "--force"],
    [["install", "extra"], "extra"],
    [["status", "--agent", "cursor"], "--agent"],
    [["remove"], "agents remove"],
    [["init", "--force"], "codemap agents install"],
  ])("refuses %j and names the way on", (args, reason) => {
    const root = project();
    const { code, err } = agents(root, ...args);
    expect(code).toBe(1);
    expect(err).toContain(reason);
    expect(treeFiles(root)).toEqual({});
  });
});

describe("codemap agents status", () => {
  function installed(): string {
    const root = project({ "package.json": "{}" });
    agents(root, "install", "--agent", "claude-code,agents-md", "--mcp");
    expect(agents(root, "status")).toMatchObject({
      code: 0,
      out: `  up to date   ${CLAUDE}\n  up to date   .mcp.json\n  up to date   ${SHARED}\n  up to date   AGENTS.md\nLast written by Codemap ${CODEMAP_VERSION}\n`,
    });
    return root;
  }

  function change(root: string, path: string, edit: (text: string) => string) {
    writeFileSync(join(root, path), edit(read(root, path)));
  }

  const again = (flags: string) =>
    `write it again with \`codemap agents install${flags}\``;

  it("finds what is missing, and install brings it back", () => {
    const root = installed();
    rmSync(join(root, SHARED));
    rmSync(join(root, ".mcp.json"));
    const { code, out } = agents(root, "status");
    expect(code).toBe(1);
    expect(out).toContain(`  missing      ${SHARED}: ${again("")}\n`);
    expect(out).toContain(
      `  missing      .mcp.json: ${again(" --agent claude-code --mcp")}\n`,
    );
    agents(root, "install");
    agents(root, "install", "--agent", "claude-code", "--mcp");
    expect(agents(root, "status").code).toBe(0);
  });

  it("tells an old version from a change by hand", () => {
    const root = installed();
    const receipt = join(dirname(CLAUDE), RECEIPT);
    const old = "the skill of an older version\n";
    writeFileSync(join(root, CLAUDE), old);
    const { out, code } = agents(root, "status");
    expect(code).toBe(1);
    expect(out).toContain(`  changed      ${CLAUDE}: `);
    expect(agents(root, "install", "--agent", "claude-code").out).toContain(
      `kept         ${CLAUDE}: it was changed`,
    );
    expect(read(root, CLAUDE)).toBe(old);

    const wrote = JSON.parse(read(root, receipt));
    wrote.wrote["SKILL.md"].sha256 = new Bun.CryptoHasher("sha256")
      .update(old)
      .digest("hex");
    writeFileSync(join(root, receipt), JSON.stringify(wrote));
    expect(agents(root, "status").out).toContain(
      `  out of date  ${CLAUDE}: ${again(" --agent claude-code")}`,
    );
    expect(agents(root, "install", "--agent", "claude-code").out).toContain(
      `updated      ${CLAUDE}`,
    );
    expect(read(root, CLAUDE)).toBe(starter);
  });

  it("finds an MCP entry with an old command, and install replaces it", () => {
    const root = installed();
    change(root, ".mcp.json", (text) => text.replace("{", '{\n  "own": 1,'));
    rmSync(join(root, "package.json"));
    const { code, out } = agents(root, "status");
    expect(code).toBe(1);
    expect(out).toContain("  out of date  .mcp.json: ");
    agents(root, "install", "--agent", "claude-code", "--mcp");
    expect(entryIn(root, ".mcp.json").command).toBe("codemap");
    expect(agents(root, "status").code).toBe(0);
  });

  it("finds an MCP entry and a section that a person changed", () => {
    const root = installed();
    change(root, ".mcp.json", (text) => text.replace('"mcp"', '"mcp", "-v"'));
    change(root, "AGENTS.md", (text) => text.replace("To find", "Find"));
    const { code, out } = agents(root, "status");
    expect(code).toBe(1);
    expect(out).toContain("  changed      .mcp.json: ");
    expect(out).toContain("  changed      AGENTS.md: ");
  });

  it("takes line ends that Git changed for the same text", () => {
    const root = installed();
    for (const path of [SHARED, CLAUDE, ".mcp.json", "AGENTS.md"]) {
      change(root, path, (text) => text.replaceAll("\n", "\r\n"));
    }
    expect(agents(root, "status").code).toBe(0);
    expect(agents(root, "uninstall").code).toBe(0);
    expect(Object.keys(treeFiles(root))).toEqual(["package.json"]);
  });

  it("says which version wrote the files", () => {
    const root = installed();
    const receipt = join(dirname(CLAUDE), RECEIPT);
    change(root, receipt, (text) =>
      text.replace(/"version": "[^"]*"/, '"version": "0.1.2"'),
    );
    expect(agents(root, "status").out).toEndWith(
      `\nLast written by Codemap 0.1.2 and ${CODEMAP_VERSION}\n`,
    );
    change(root, CLAUDE, () => "Mine.\n");
    agents(root, "uninstall");
    expect(agents(root, "status").out).toEndWith(
      "\nLast written by Codemap 0.1.2\n",
    );
  });

  it("says when nothing is installed, and exits 1", () => {
    const { code, out } = agents(project(), "status");
    expect(code).toBe(1);
    expect(out).toContain("codemap agents install");
  });

  it("names a receipt it can't read", () => {
    const root = project({ [join(dirname(SHARED), RECEIPT)]: "{" });
    const { code, err } = agents(root, "status");
    expect(code).toBe(1);
    expect(err).toContain(RECEIPT);
  });
});

describe("codemap agents uninstall", () => {
  describe.each([
    ["an empty project", {}],
    ["own files", OWN_FILES],
    ["own files with CRLF", withLineEnds(OWN_FILES, "\r\n")],
  ])("after install, in %s", (_name, files) => {
    it.each([...TOOLS, TOOLS.join()])(
      "gives back every byte for %s",
      (tool) => {
        const root = project(files);
        expect(agents(root, "install", "--agent", tool, "--mcp").code).toBe(0);
        expect(treeFiles(root)).not.toEqual(files);
        expect(agents(root, "uninstall").code).toBe(0);
        expect(treeFiles(root)).toEqual(files);
        expect(existsSync(join(root, ".agents"))).toBe(
          ".agents/skills/own/SKILL.md" in files,
        );
      },
    );
  });

  it.each(["{}", "{ }\n", '\uFEFF{\r\n\t"own": 1\r\n}', '{"mcpServers":{}}'])(
    "gives back an MCP file that was %j",
    (text) => {
      const root = project({ ".mcp.json": text });
      agents(root, "install", "--agent", "claude-code", "--mcp");
      expect(read(root, ".mcp.json")).toContain('"codemap"');
      expect(agents(root, "uninstall").code).toBe(0);
      expect(treeFiles(root)).toEqual({ ".mcp.json": text });
    },
  );

  it("removes a file of its own also after an update", () => {
    const root = project({ "package.json": "{}" });
    agents(root, "install", "--agent", "claude-code", "--mcp");
    rmSync(join(root, "package.json"));
    const { out } = agents(root, "install", "--agent", "claude-code", "--mcp");
    expect(out).toContain("updated      .mcp.json\n");
    expect(agents(root, "uninstall").code).toBe(0);
    expect(treeFiles(root)).toEqual({});
  });

  it("keeps what a person changed and names it, and removes the rest", () => {
    const root = project({ "package.json": "{}" });
    agents(root, "install", "--agent", "claude-code", "--mcp");
    const mine = `${starter}\nAlso ask about our widgets.\n`;
    writeFileSync(join(root, CLAUDE), mine);
    const { code, out } = agents(root, "uninstall");
    expect(code).toBe(1);
    expect(out).toContain(`kept         ${CLAUDE}: `);
    expect(out).toContain("removed      .mcp.json\n");
    expect(read(root, CLAUDE)).toBe(mine);
    expect(existsSync(join(root, ".mcp.json"))).toBe(false);
    expect(agents(root, "status").out).toContain(`changed      ${CLAUDE}`);
  });

  it("keeps servers and text that were added later", () => {
    const root = project();
    agents(root, "install", "--agent", "gemini,agents-md", "--mcp");
    writeFileSync(
      join(root, "AGENTS.md"),
      `${read(root, "AGENTS.md")}Later.\n`,
    );
    const settings = JSON.parse(read(root, ".gemini/settings.json"));
    settings.mcpServers.own = { command: "own" };
    writeFileSync(
      join(root, ".gemini/settings.json"),
      JSON.stringify(settings),
    );
    expect(agents(root, "uninstall").code).toBe(0);
    expect(treeFiles(root)).toEqual({
      ".gemini/settings.json": '{"mcpServers":{"own":{"command":"own"}}}',
      "AGENTS.md": "Later.\n",
    });
  });

  it("follows only files that Codemap writes, whatever a receipt says", () => {
    const outside = makeDir("codemap-agents-outside-");
    writeProjectFiles(outside, { "a.json": '{"mcpServers": {"codemap": 1}}' });
    const name = join(outside, "a.json");
    const wrote = { [name]: { sha256: "", created: "file" } };
    const receipt = { tool: "codemap", version: "9.0.0", wrote };
    const root = project({
      [join(dirname(SHARED), RECEIPT)]: JSON.stringify(receipt),
    });
    const { code, out } = agents(root, "uninstall");
    expect(code).toBe(1);
    expect(out).toContain("9.0.0 wrote it");
    expect(existsSync(name)).toBe(true);
  });

  it("has nothing to remove where nothing is installed", () => {
    expect(agents(project(), "uninstall")).toMatchObject({
      code: 0,
      out: "Nothing to remove.\n",
    });
  });
});

describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "a write that fails",
  () => {
    const SKILLS = dirname(SHARED);
    const receiptFile = join(SKILLS, RECEIPT);

    function readOnly(root: string, path: string, run: () => void): void {
      const mode = path === SKILLS ? 0o555 : 0o444;
      chmodSync(join(root, path), mode);
      run();
      chmodSync(join(root, path), mode | 0o200);
    }

    function withOldSkill(): string {
      const root = project();
      agents(root, "install");
      const old = "the skill of an older version\n";
      const receipt = JSON.parse(read(root, receiptFile));
      receipt.wrote["SKILL.md"].sha256 = new Bun.CryptoHasher("sha256")
        .update(old)
        .digest("hex");
      writeProjectFiles(root, {
        [SHARED]: old,
        [receiptFile]: JSON.stringify(receipt),
      });
      return root;
    }

    it.each([SHARED, receiptFile])(
      "of %s during an update leaves both files as they were",
      (path) => {
        const root = withOldSkill();
        const before = treeFiles(root);
        readOnly(root, path, () => {
          const { code, out } = agents(root, "install");
          expect(code).toBe(1);
          expect(out).toContain(`kept         ${SHARED}: EACCES`);
          expect(treeFiles(root)).toEqual(before);
        });
        expect(agents(root, "install").out).toContain(`updated      ${SHARED}`);
        expect(agents(root, "uninstall").code).toBe(0);
        expect(treeFiles(root)).toEqual({});
      },
    );

    it("isn't in the receipt that the next part writes", () => {
      const root = project({ "AGENTS.md": "Mine.\n" });
      readOnly(root, "AGENTS.md", () => {
        const { code } = agents(root, "install", "--agent", "agents-md");
        expect(code).toBe(1);
      });
      expect(Object.keys(JSON.parse(read(root, receiptFile)).wrote)).toEqual([
        "SKILL.md",
      ]);
      expect(read(root, "AGENTS.md")).toBe("Mine.\n");
    });

    it("during a first install leaves nothing behind", () => {
      const root = project({ "keep.txt": "" });
      chmodSync(root, 0o555);
      expect(agents(root, "install").code).toBe(1);
      chmodSync(root, 0o755);
      expect(treeFiles(root)).toEqual({ "keep.txt": "" });
    });

    it.each([SKILLS, "AGENTS.md"])(
      "of %s during uninstall keeps the receipt, so it works later",
      (path) => {
        const root = project({ "AGENTS.md": "Mine.\n" });
        agents(root, "install", "--agent", "agents-md");
        readOnly(root, path, () => {
          expect(agents(root, "uninstall").code).toBe(1);
        });
        expect(agents(root, "uninstall").code).toBe(0);
        expect(treeFiles(root)).toEqual({ "AGENTS.md": "Mine.\n" });
      },
    );
  },
);

describe("a lost receipt", () => {
  const all = ["install", "--agent", "claude-code,agents-md", "--mcp"];
  const claudeReceipt = join(dirname(CLAUDE), RECEIPT);
  const sharedReceipt = join(dirname(SHARED), RECEIPT);

  it("is named by status and uninstall, with the command that helps", () => {
    const root = project();
    agents(root, ...all);
    rmSync(join(root, claudeReceipt));
    rmSync(join(root, sharedReceipt));
    const before = treeFiles(root);
    const status = agents(root, "status");
    const uninstall = agents(root, "uninstall");
    expect([status.code, uninstall.code]).toEqual([1, 1]);
    for (const [path, command] of [
      [SHARED, "codemap agents install"],
      [CLAUDE, "codemap agents install --agent claude-code"],
      [".mcp.json", "codemap agents install --agent claude-code --mcp"],
      ["AGENTS.md", "codemap agents install --agent agents-md"],
    ]) {
      const note = `${path}: it has no receipt. \`${command}\` writes one`;
      expect(status.out).toContain(`  no receipt   ${note}`);
      expect(uninstall.out).toContain(`  kept         ${note}`);
    }
    expect(treeFiles(root)).toEqual(before);
  });

  it("comes back with install, and uninstall removes everything", () => {
    const root = project({ "GEMINI.md": "Mine.\n" });
    agents(root, ...all);
    rmSync(join(root, claudeReceipt));
    rmSync(join(root, sharedReceipt));
    const { code, out } = agents(root, ...all);
    expect(code).toBe(0);
    expect(out).toContain(`up to date   ${CLAUDE}: its receipt was missing`);
    expect(agents(root, "status").code).toBe(0);
    expect(agents(root, "uninstall").code).toBe(0);
    expect(treeFiles(root)).toEqual({ "GEMINI.md": "Mine.\n" });
  });

  it("doesn't cost a person the file that Codemap's entry was put into", () => {
    const root = project({ ".mcp.json": "{ }" });
    agents(root, "install", "--agent", "claude-code", "--mcp");
    rmSync(join(root, claudeReceipt));
    agents(root, "install", "--agent", "claude-code", "--mcp");
    expect(agents(root, "uninstall").code).toBe(0);
    expect(JSON.parse(read(root, ".mcp.json"))).toEqual({ mcpServers: {} });
  });

  it("is named beside a skill that isn't the current text", () => {
    const root = project({ [SHARED]: "older or somebody else's\n" });
    for (const command of ["status", "uninstall"]) {
      const { code, out } = agents(root, command);
      expect(code).toBe(1);
      expect(out).toContain(`${SHARED}: it has no receipt`);
      expect(out).toContain("delete it");
    }
    expect(Object.keys(treeFiles(root))).toEqual([SHARED]);
  });
});

it("one receipt holds the entry that two tools share, whoever comes later", () => {
  const files = { "package.json": "{}", ".mcp.json": '{"own": 1}' };
  const root = project(files);
  agents(root, "install", "--agent", "copilot", "--mcp");
  agents(root, "install", "--agent", "claude-code", "--mcp");
  rmSync(join(root, "package.json"));
  const { out } = agents(root, "install", "--agent", "claude-code", "--mcp");
  expect(out).toContain("updated      .mcp.json\n");
  expect(agents(root, "status").code).toBe(0);
  expect(agents(root, "uninstall").code).toBe(0);
  expect(treeFiles(root)).toEqual({ ".mcp.json": files[".mcp.json"] });
});

describe.skipIf(!canCreateSymlinks())("links", () => {
  function linked(root: string, path: string, target: string): void {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    symlinkSync(target, join(root, path));
  }

  it.each([
    [".claude", {}],
    [".claude/skills", {}],
    [".claude/skills/codemap", { "SKILL.md": "theirs" }],
    [CLAUDE, undefined],
    [join(dirname(CLAUDE), RECEIPT), undefined],
    [".mcp.json", undefined],
  ])("never writes or deletes through %s out of the project", (path, tree) => {
    const root = project();
    const outside = makeDir("codemap-agents-outside-");
    writeProjectFiles(outside, tree ?? { file: "{}" });
    const before = treeFiles(outside);
    linked(root, path, tree === undefined ? join(outside, "file") : outside);
    const { code, out } = agents(
      root,
      "install",
      "--agent",
      "claude-code",
      "--mcp",
    );
    expect(code).toBe(1);
    expect(out).toContain("leads out of the project");
    agents(root, "uninstall");
    expect(treeFiles(outside)).toEqual(before);
  });

  it("doesn't edit a file that became a link out of the project later", () => {
    const root = project();
    agents(root, "install", "--agent", "claude-code", "--mcp");
    const outside = join(makeDir("codemap-agents-outside-"), "mcp.json");
    const text = read(root, ".mcp.json");
    writeFileSync(outside, text);
    rmSync(join(root, ".mcp.json"));
    symlinkSync(outside, join(root, ".mcp.json"));
    const { code, out } = agents(root, "uninstall");
    expect(code).toBe(1);
    expect(out).toContain("kept         .mcp.json: ");
    expect(readFileSync(outside, "utf8")).toBe(text);
  });

  it("writes once where .claude/skills links to the shared folder", () => {
    const root = project();
    linked(root, ".claude/skills", "../.agents/skills");
    mkdirSync(join(root, ".agents/skills"), { recursive: true });
    const { out } = agents(root, "install", "--agent", "claude-code,cursor");
    expect(out.match(/wrote/g)).toHaveLength(1);
    expect(read(root, SHARED)).toBe(starter);
    expect(agents(root, "status").code).toBe(0);
    expect(agents(root, "uninstall").code).toBe(0);
    expect(existsSync(join(root, SHARED))).toBe(false);
  });
});

describe("a project that `agents init` of 0.12 to 0.15 set up", () => {
  const linkModes = canCreateSymlinks() ? ["copies", "links"] : ["copies"];
  const states = ["new project", "own files"] as const;

  function oldProject(
    state: (typeof states)[number],
    mode = "copies",
    eol = "\n",
  ): string {
    const { after, links } = oldSetup[state];
    const root = project(withLineEnds(after as unknown as Files, eol));
    if (mode === "links") {
      for (const [path, target] of Object.entries(links)) {
        rmSync(join(root, path));
        symlinkSync(target, join(root, path));
      }
    }
    return root;
  }

  function filesOf(root: string): Files {
    const { ".codemap/.gitignore": _index, ...files } = treeFiles(root);
    return files;
  }

  it.each(states.flatMap((state) => linkModes.map((mode) => [state, mode])))(
    "is clean after uninstall: %s, %s",
    (state, mode) => {
      const root = oldProject(state as (typeof states)[number], mode);
      expect(agents(root, "uninstall")).toMatchObject({ code: 0, err: "" });
      const before = oldSetup[state as (typeof states)[number]].before as Files;
      const gemini = ".gemini/settings.json";
      expect(filesOf(root)).toEqual(
        gemini in before
          ? // External: 0.15 wrote this comma itself where there was none.
            {
              ...before,
              [gemini]: before[gemini]!.replace('"dark",', '"dark"'),
            }
          : before,
      );
      expect(existsSync(join(root, ".windsurf"))).toBe(false);
    },
  );

  it("is recognised after Git changed the line ends", () => {
    const root = oldProject("new project", "copies", "\r\n");
    expect(agents(root, "uninstall").code).toBe(0);
    expect(filesOf(root)).toEqual({});
  });

  it("is named by status, and install asks to remove it first", () => {
    const root = oldProject("new project");
    const before = treeFiles(root);
    const status = agents(root, "status");
    expect(status.code).toBe(1);
    expect(status.out).toContain("old way      .agents/rules/codemap.md: ");
    const install = agents(root, "install");
    expect(install.code).toBe(1);
    expect(install.err).toContain("codemap agents uninstall");
    expect(treeFiles(root)).toEqual(before);
    agents(root, "uninstall");
    expect(agents(root, "install").code).toBe(0);
  });

  it("keeps and names what a person changed", () => {
    const root = oldProject("new project", linkModes.at(-1));
    const edited = {
      ".agents/rules/codemap.md": `${read(root, ".agents/rules/codemap.md")}Mine.\n`,
      "CLAUDE.md": read(root, "CLAUDE.md").replace("# Codemap", "# Ours"),
      ".mcp.json": read(root, ".mcp.json").replace("latest", "next"),
      ".cursor/mcp.json": read(root, ".cursor/mcp.json").replace(
        '"command"',
        '"env": {}, "command"',
      ),
    };
    writeProjectFiles(root, edited);
    const status = agents(root, "status");
    const { code, out } = agents(root, "uninstall");
    expect(code).toBe(1);
    for (const path of Object.keys(edited)) {
      const [line] = out.match(
        new RegExp(`^  kept +${RegExp.escape(path)}: .*$`, "m"),
      )!;
      expect(status.out).toContain(`${line}\n`);
    }
    const again = agents(root, "status");
    expect(again.code).toBe(1);
    expect(again.out).toContain("  kept         .agents/rules/codemap.md: ");
    expect(again.out).not.toContain("Nothing is installed here");
    expect(filesOf(root)).toMatchObject(edited);
    expect(existsSync(join(root, ".claude/settings.json"))).toBe(true);
    expect(existsSync(join(root, "GEMINI.md"))).toBe(false);
    if (linkModes.includes("links")) {
      expect(existsSync(join(root, ".cursor/rules/codemap.mdc"))).toBe(true);
    }
    agents(root, "install");
    expect(read(root, SHARED)).toBe(starter);
    const beside = agents(root, "status");
    expect(beside.code).toBe(1);
    expect(beside.out).toContain("  kept         .agents/rules/codemap.md: ");
  });

  it("counts for status when only a changed MCP entry is left", () => {
    const root = oldProject("new project");
    const changed = read(root, ".mcp.json").replace("latest", "next");
    writeProjectFiles(root, { ".mcp.json": changed });
    agents(root, "uninstall");
    agents(root, "install");
    const { code, out } = agents(root, "status");
    expect(code).toBe(1);
    expect(out).toContain("  kept         .mcp.json: it was changed since");
  });

  it("isn't confused with an MCP entry of the person's own", () => {
    const own = '{"mcpServers": {"codemap": {"command": "mine", "args": []}}}';
    const root = project({ ".cursor/mcp.json": own });
    agents(root, "install");
    const { code, out } = agents(root, "status");
    expect(code).toBe(0);
    expect(out).toContain(
      "  kept         .cursor/mcp.json: its codemap entry isn't one that Codemap wrote\n",
    );
  });

  it
    .skipIf(!canCreateSymlinks())
    .each([".agents", ".cursor", ".mcp.json", "GEMINI.md"])(
    "stays where %s leads out of the project",
    (path) => {
      const outside = oldProject("new project", "links");
      const before = treeFiles(outside);
      const root = project();
      symlinkSync(join(outside, path), join(root, path));
      agents(root, "uninstall");
      expect(treeFiles(outside)).toEqual(before);
    },
  );

  it.skipIf(!canCreateSymlinks())("leaves links that a person made", () => {
    const root = oldProject("new project");
    writeProjectFiles(root, { "mine.md": "Mine.\n" });
    for (const [path, target] of [
      [".cursor/rules/codemap.mdc", "../../mine.md"],
      ["CLAUDE.md", "AGENTS.md"],
    ] as const) {
      rmSync(join(root, path));
      symlinkSync(target, join(root, path));
    }
    expect(agents(root, "uninstall").code).toBe(0);
    expect(read(root, ".cursor/rules/codemap.mdc")).toBe("Mine.\n");
    expect(readlinkSync(join(root, "CLAUDE.md"))).toBe("AGENTS.md");
    expect(existsSync(join(root, "AGENTS.md"))).toBe(false);
  });

  it.skipIf(!canCreateSymlinks())(
    "keeps the links to a rule that a person took over",
    () => {
      const root = oldProject("new project", "links");
      writeProjectFiles(root, { ".agents/rules/codemap.md": "Mine.\n" });
      const { code, out } = agents(root, "uninstall");
      expect(code).toBe(0);
      expect(out).not.toContain("codemap.mdc");
      expect(read(root, ".cursor/rules/codemap.mdc")).toBe("Mine.\n");
    },
  );

  it.skipIf(!canCreateSymlinks())(
    "is clean where CLAUDE.md links to AGENTS.md",
    () => {
      const root = oldProject("own files");
      rmSync(join(root, "CLAUDE.md"));
      symlinkSync("AGENTS.md", join(root, "CLAUDE.md"));
      expect(agents(root, "uninstall").code).toBe(0);
      expect(read(root, "CLAUDE.md")).toBe("# Agents\n\nBe nice.\n");
    },
  );

  it("leaves the entry for all projects of the user, and names its file", () => {
    const root = project();
    writeProjectFiles(home, oldSetup.home);
    const { out } = agents(root, "uninstall");
    const [path] = Object.keys(oldSetup.home) as [string];
    expect(out).toContain(join(home, path));
    expect(treeFiles(home)).toEqual(oldSetup.home);
  });
});
