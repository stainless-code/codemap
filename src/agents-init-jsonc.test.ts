import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  appendToStringArray,
  detectJsonIndentUnit,
  setObjectMember,
} from "./agents-init-jsonc";
import {
  entryIsCodemapWritten,
  upsertMcpServersFile,
  upsertVsCodeMcpFile,
} from "./agents-init-mcp";
import type { McpServerEntry } from "./agents-init-mcp";
import { canCreateSymlinks } from "./test/symlink-capable";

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
    dir: mkdtempSync(join(tmpdir(), "codemap-jsonc-proj-")),
    home: mkdtempSync(join(tmpdir(), "codemap-jsonc-home-")),
  };
}

function cleanup(dir: string, home: string): void {
  rmSync(dir, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
}

function writeProjectFile(dir: string, rel: string, content: string): void {
  const abs = join(dir, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, content, "utf-8");
}

function readProjectFile(dir: string, rel: string): string {
  return readFileSync(join(dir, rel), "utf-8");
}

describe("agents init MCP JSON preservation (S7/S8/S9, real CLI)", () => {
  it("S7: tabs, CRLF, long numbers and short arrays outside the codemap entry stay byte-identical", () => {
    const { dir, home } = makeProject();
    try {
      const original =
        "{\r\n" +
        '\t"mcpServers": {\r\n' +
        '\t\t"other": {\r\n' +
        '\t\t\t"command": "other-server",\r\n' +
        '\t\t\t"args": ["--flag"],\r\n' +
        '\t\t\t"big": 12345678901234567890,\r\n' +
        '\t\t\t"ratio": 1.0,\r\n' +
        '\t\t\t"note": "café"\r\n' +
        "\t\t}\r\n" +
        "\t},\r\n" +
        '\t"custom": true\r\n' +
        "}\r\n";
      writeProjectFile(dir, ".mcp.json", original);
      const r = runCli(dir, home, ["--force", "--mcp", "--write"]);
      expect(r.status).toBe(0);
      const after = readProjectFile(dir, ".mcp.json");
      expect(after).toContain('\t\t\t"big": 12345678901234567890,');
      expect(after).toContain('\t\t\t"ratio": 1.0,');
      expect(after).toContain('"args": ["--flag"]');
      expect(after).toContain('\t"custom": true');
      expect(/(^|[^\r])\n/.test(after)).toBe(false);
      const parsed = JSON.parse(after) as {
        mcpServers: Record<string, { command: string }>;
      };
      expect(parsed.mcpServers.other.command).toBe("other-server");
      expect(parsed.mcpServers.codemap.command.length).toBeGreaterThan(0);

      const second = runCli(dir, home, ["--force", "--mcp", "--write"]);
      expect(second.status).toBe(0);
      expect(readProjectFile(dir, ".mcp.json")).toBe(after);
    } finally {
      cleanup(dir, home);
    }
  });

  it("S8: comments, trailing commas and a BOM in .vscode/mcp.json are kept and do not stop the run", () => {
    const { dir, home } = makeProject();
    try {
      const original =
        "\uFEFF{\n" +
        "  // servers below\n" +
        '  "servers": {\n' +
        '    "other": { "command": "x", "args": [], },\n' +
        "  },\n" +
        "}\n";
      writeProjectFile(dir, ".vscode/mcp.json", original);
      const r = runCli(dir, home, ["--force", "--mcp", "--write"]);
      expect(r.status).toBe(0);
      const after = readProjectFile(dir, ".vscode/mcp.json");
      expect(after.charCodeAt(0)).toBe(0xfeff);
      expect(after).toContain("// servers below");
      expect(after).toContain('"codemap"');
      expect(after).toContain('"other"');

      const second = runCli(dir, home, ["--force", "--mcp", "--write"]);
      expect(second.status).toBe(0);
      expect(second.stdout).toContain("already up to date");
      expect(readProjectFile(dir, ".vscode/mcp.json")).toBe(after);
    } finally {
      cleanup(dir, home);
    }
  });

  it("S8: an unreadable file is named, the entry is printed for hand-adding, other tools are still written, exit 1", () => {
    const { dir, home } = makeProject();
    try {
      writeProjectFile(dir, ".cursor/mcp.json", "{ not json");
      const r = runCli(dir, home, ["--force", "--mcp", "--write"]);
      expect(r.status).toBe(1);
      const out = r.stdout + r.stderr;
      expect(out).toContain(".cursor/mcp.json");
      expect(out).toContain("by hand");
      expect(out).toContain('"mcpServers"');
      expect(readProjectFile(dir, ".cursor/mcp.json")).toBe("{ not json");
      expect(readProjectFile(dir, ".mcp.json")).toContain('"codemap"');
    } finally {
      cleanup(dir, home);
    }
  });

  it("S8: a foreign codemap entry is kept without --force; --force replaces it", () => {
    const { dir, home } = makeProject();
    try {
      const original =
        "{\n" +
        '  "mcpServers": {\n' +
        '    "codemap": { "command": "my-codemap", "args": ["--root", "/mine"], "env": { "X": "1" } }\n' +
        "  }\n" +
        "}\n";
      writeProjectFile(dir, ".mcp.json", original);
      const kept = runCli(dir, home, ["--mcp", "--write"]);
      expect(kept.status).toBe(0);
      expect(kept.stdout + kept.stderr).toContain(
        "Keeping your existing codemap entry",
      );
      expect(kept.stdout + kept.stderr).toContain(
        "kept: .mcp.json (Claude Code)",
      );
      expect(kept.stdout + kept.stderr).not.toContain("failed:");
      expect(readProjectFile(dir, ".mcp.json")).toBe(original);

      const forced = runCli(dir, home, ["--force", "--mcp", "--write"]);
      expect(forced.status).toBe(0);
      const after = readProjectFile(dir, ".mcp.json");
      expect(after).not.toContain("my-codemap");
      expect(after).not.toContain('"/mine"');
      const parsed = JSON.parse(after) as {
        mcpServers: Record<string, { command: string }>;
      };
      expect(parsed.mcpServers.codemap.command).not.toBe("my-codemap");
    } finally {
      cleanup(dir, home);
    }
  });

  it("S9: a .mcp.json link to outside the project is not written through", () => {
    const { dir, home } = makeProject();
    const outside = mkdtempSync(join(tmpdir(), "codemap-jsonc-out-"));
    try {
      const outsideFile = join(outside, "shared-mcp.json");
      writeFileSync(outsideFile, '{ "mcpServers": {} }\n', "utf-8");
      symlinkSync(outsideFile, join(dir, ".mcp.json"));
      const r = runCli(dir, home, ["--force", "--mcp", "--write"]);
      expect(r.status).toBe(1);
      expect(r.stdout + r.stderr).toContain(".mcp.json");
      expect(readFileSync(outsideFile, "utf-8")).toBe('{ "mcpServers": {} }\n');
      expect(readProjectFile(dir, ".cursor/mcp.json")).toContain('"codemap"');
    } finally {
      cleanup(dir, home);
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("S9: a GEMINI.md link to outside the project is not written through", () => {
    const { dir, home } = makeProject();
    const outside = mkdtempSync(join(tmpdir(), "codemap-jsonc-out-"));
    try {
      const outsideFile = join(outside, "G.md");
      writeFileSync(outsideFile, "# Mine\n", "utf-8");
      symlinkSync(outsideFile, join(dir, "GEMINI.md"));
      const r = runCli(dir, home, ["--agent", "gemini-md"]);
      expect(r.status).toBe(1);
      expect(r.stdout + r.stderr).toContain("GEMINI.md");
      expect(readFileSync(outsideFile, "utf-8")).toBe("# Mine\n");
    } finally {
      cleanup(dir, home);
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("S9: a pointer link inside the project (CLAUDE.md -> AGENTS.md) keeps working", () => {
    const { dir, home } = makeProject();
    try {
      writeProjectFile(dir, "AGENTS.md", "# Hi\n");
      symlinkSync("AGENTS.md", join(dir, "CLAUDE.md"));
      const r = runCli(dir, home, ["--agent", "claude-md"]);
      expect(r.status).toBe(0);
      expect(readProjectFile(dir, "AGENTS.md")).toContain(
        "<!-- codemap-pointer:begin -->",
      );
    } finally {
      cleanup(dir, home);
    }
  });

  it("S9: a linked .cursor folder pointing outside is not written through", () => {
    const { dir, home } = makeProject();
    const outside = mkdtempSync(join(tmpdir(), "codemap-jsonc-outdir-"));
    try {
      const outsideFile = join(outside, "mcp.json");
      writeFileSync(outsideFile, '{ "mcpServers": {} }\n', "utf-8");
      symlinkSync(outside, join(dir, ".cursor"), "dir");
      const r = runCli(dir, home, ["--force", "--mcp", "--write"]);
      expect(r.status).toBe(1);
      expect(r.stdout + r.stderr).toContain(".cursor/mcp.json");
      expect(readFileSync(outsideFile, "utf-8")).toBe('{ "mcpServers": {} }\n');
      expect(readProjectFile(dir, ".mcp.json")).toContain('"codemap"');
    } finally {
      cleanup(dir, home);
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("S9: a link chain (.mcp.json -> inner -> outside) is not written through", () => {
    const { dir, home } = makeProject();
    const outside = mkdtempSync(join(tmpdir(), "codemap-jsonc-chain-"));
    try {
      const outsideFile = join(outside, "mcp.json");
      writeFileSync(outsideFile, '{ "mcpServers": {} }\n', "utf-8");
      const inner = join(dir, "inner-mcp.json");
      symlinkSync(outsideFile, inner);
      symlinkSync(inner, join(dir, ".mcp.json"));
      const r = runCli(dir, home, ["--force", "--mcp", "--write"]);
      expect(r.status).toBe(1);
      expect(readFileSync(outsideFile, "utf-8")).toBe('{ "mcpServers": {} }\n');
      expect(readProjectFile(dir, ".cursor/mcp.json")).toContain('"codemap"');
    } finally {
      cleanup(dir, home);
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it.skipIf(!canCreateSymlinks())(
    "S9: a link chain whose last link is broken and points outside is not written through",
    () => {
      const { dir, home } = makeProject();
      const outside = mkdtempSync(join(tmpdir(), "codemap-jsonc-broken-"));
      try {
        const missing = join(outside, "missing.json");
        const inner = join(dir, "inner-mcp.json");
        symlinkSync(missing, inner);
        symlinkSync(inner, join(dir, ".mcp.json"));
        const r = runCli(dir, home, ["--force", "--mcp", "--write"]);
        expect(r.status).toBe(1);
        expect(existsSync(missing)).toBe(false);
        expect(readProjectFile(dir, ".cursor/mcp.json")).toContain('"codemap"');
      } finally {
        cleanup(dir, home);
        rmSync(outside, { recursive: true, force: true });
      }
    },
  );

  it("S9: a project reached through a link still honours in-project links", () => {
    const { dir, home } = makeProject();
    const linkParent = mkdtempSync(join(tmpdir(), "codemap-jsonc-rootlink-"));
    try {
      writeProjectFile(dir, "AGENTS.md", "# Hi\n");
      symlinkSync("AGENTS.md", join(dir, "CLAUDE.md"));
      const linked = join(linkParent, "proj");
      symlinkSync(dir, linked, "dir");
      const r = runCli(linked, home, ["--agent", "claude-md"]);
      expect(r.status).toBe(0);
      expect(readProjectFile(dir, "AGENTS.md")).toContain(
        "<!-- codemap-pointer:begin -->",
      );
    } finally {
      cleanup(dir, home);
      rmSync(linkParent, { recursive: true, force: true });
    }
  });

  it("a refused pointer target is named, the other targets still run, exit 1", () => {
    const { dir, home } = makeProject();
    const outside = mkdtempSync(join(tmpdir(), "codemap-jsonc-ptr-"));
    try {
      const outsideFile = join(outside, "CLAUDE.md");
      writeFileSync(outsideFile, "# Mine\n", "utf-8");
      symlinkSync(outsideFile, join(dir, "CLAUDE.md"));
      const r = runCli(dir, home, [
        "--agent",
        "claude-md",
        "--agent",
        "gemini-md",
      ]);
      expect(r.status).toBe(1);
      expect(r.stdout).toContain("Failed CLAUDE.md");
      expect(readProjectFile(dir, "GEMINI.md")).toContain(
        "<!-- codemap-pointer:begin -->",
      );
      expect(readFileSync(outsideFile, "utf-8")).toBe("# Mine\n");
    } finally {
      cleanup(dir, home);
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("the Claude permission is skipped (and said so) when the entry is the user's", () => {
    const { dir, home } = makeProject();
    try {
      writeProjectFile(
        dir,
        ".mcp.json",
        JSON.stringify({
          mcpServers: {
            codemap: { command: "node", args: ["./tools/x.js"] },
          },
        }),
      );
      writeProjectFile(dir, ".claude/settings.json", '{\n  "model": "x"\n}\n');
      const r = runCli(dir, home, ["--mcp", "--write"]);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain(
        "Skipped the mcp__codemap__* permission in .claude/settings.json",
      );
      expect(readProjectFile(dir, ".claude/settings.json")).toBe(
        '{\n  "model": "x"\n}\n',
      );
      expect(readProjectFile(dir, ".mcp.json")).toContain("./tools/x.js");
    } finally {
      cleanup(dir, home);
    }
  });

  it('"permissions": null in settings.json is treated as absent', () => {
    const { dir, home } = makeProject();
    try {
      writeProjectFile(
        dir,
        ".claude/settings.json",
        '{\n  "model": "x",\n  "permissions": null\n}\n',
      );
      const r = runCli(dir, home, ["--mcp", "--write"]);
      expect(r.status).toBe(0);
      const after = JSON.parse(
        readProjectFile(dir, ".claude/settings.json"),
      ) as {
        model: string;
        permissions: { allow: string[] };
      };
      expect(after.model).toBe("x");
      expect(after.permissions.allow).toContain("mcp__codemap__*");
    } finally {
      cleanup(dir, home);
    }
  });

  it("invalid UTF-8 in a config file refuses that file, bytes untouched", () => {
    const { dir, home } = makeProject();
    try {
      const bad = Buffer.from([0x7b, 0x22, 0xff, 0x7d]);
      mkdirSync(join(dir, ".cursor"), { recursive: true });
      writeFileSync(join(dir, ".cursor", "mcp.json"), bad);
      const r = runCli(dir, home, ["--mcp", "--write"]);
      expect(r.status).toBe(1);
      expect(r.stdout).toContain("Could not write .cursor/mcp.json");
      expect(readFileSync(join(dir, ".cursor", "mcp.json"))).toEqual(bad);
      expect(readProjectFile(dir, ".mcp.json")).toContain('"codemap"');
    } finally {
      cleanup(dir, home);
    }
  });

  it("Claude settings: foreign keys and tab formatting stay byte-identical", () => {
    const { dir, home } = makeProject();
    try {
      const original =
        "{\n" +
        '\t"model": "x",\n' +
        '\t"permissions": {\n' +
        '\t\t"allow": ["Bash(ls)"]\n' +
        "\t}\n" +
        "}\n";
      writeProjectFile(dir, ".claude/settings.json", original);
      const r = runCli(dir, home, [
        "--mcp",
        "--write",
        "--agent",
        "claude-code",
      ]);
      expect(r.status).toBe(0);
      const after = readProjectFile(dir, ".claude/settings.json");
      expect(after).toContain('\t"model": "x",');
      expect(after).toContain('"Bash(ls)"');
      expect(after).toContain("mcp__codemap__*");

      const second = runCli(dir, home, [
        "--mcp",
        "--write",
        "--agent",
        "claude-code",
      ]);
      expect(second.status).toBe(0);
      expect(readProjectFile(dir, ".claude/settings.json")).toBe(after);
    } finally {
      cleanup(dir, home);
    }
  });
});

function parseTolerant(text: string): unknown {
  let out = "";
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  let inStr = false;
  while (i < text.length) {
    const c = text[i] as string;
    if (inStr) {
      out += c;
      if (c === "\\") {
        out += text[i + 1] ?? "";
        i += 2;
        continue;
      }
      if (c === '"') inStr = false;
      i++;
      continue;
    }
    if (c === '"') {
      inStr = true;
      out += c;
      i++;
      continue;
    }
    if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    out += c;
    i++;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1")) as unknown;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const RANDOM_ENTRY: McpServerEntry = {
  command: "npx",
  args: ["-y", "codemap@latest"],
};

function foreignBlockLines(name: string, shape: number, u: string): string[] {
  const i2 = u + u;
  const i3 = u + u + u;
  if (shape === 0) {
    return [
      `${i2}"${name}": {`,
      `${i3}"command": "srv-cmd",`,
      `${i3}"args": ["--x", "y"]`,
      `${i2}}`,
    ];
  }
  if (shape === 1) {
    return [
      `${i2}"${name}": {`,
      `${i3}"limits": {"big": 12345678901234567890, "ratio": 1.0},`,
      `${i3}"note": "café ☃",`,
      `${i3}"empty": []`,
      `${i2}}`,
    ];
  }
  return [
    `${i2}"${name}": {`,
    `${i3}"command": "srv",`,
    `${i3}"env": {"A": "1", "B": "two"}`,
    `${i2}}`,
  ];
}

describe("agents init MCP leftovers (real CLI)", () => {
  it("accepts its own entry with the keys in another order", () => {
    const { dir, home } = makeProject();
    try {
      expect(runCli(dir, home, ["--force", "--mcp", "--write"]).status).toBe(0);
      const file = JSON.parse(readProjectFile(dir, ".mcp.json"));
      const { command, args, ...rest } = file.mcpServers.codemap;
      const sorted = `${JSON.stringify({ mcpServers: { codemap: { args, ...rest, command } } }, null, 2)}\n`;
      writeProjectFile(dir, ".mcp.json", sorted);

      const again = runCli(dir, home, ["--force", "--mcp", "--write"]);
      expect(again.status).toBe(0);
      expect(readProjectFile(dir, ".mcp.json")).toBe(sorted);
    } finally {
      cleanup(dir, home);
    }
  });

  it.skipIf(!canCreateSymlinks() || process.platform === "win32")(
    "refuses a link that leaves the project through a linked folder and ..",
    () => {
      const { dir, home } = makeProject();
      const outside = mkdtempSync(join(tmpdir(), "codemap-jsonc-out-"));
      try {
        mkdirSync(join(outside, "inner"));
        writeProjectFile(outside, "target.json", "{}");
        writeProjectFile(dir, "target.json", "{}");
        symlinkSync(join(outside, "inner"), join(dir, "d"));
        symlinkSync("d/../target.json", join(dir, ".mcp.json"));

        const r = runCli(dir, home, ["--force", "--mcp", "--write"]);
        expect(r.status).toBe(1);
        expect(readProjectFile(outside, "target.json")).toBe("{}");
      } finally {
        cleanup(dir, home);
        rmSync(outside, { recursive: true, force: true });
      }
    },
  );
});

describe("agents init MCP JSON prove-it (300 seeded files)", () => {
  it("everything outside the codemap entry is byte-identical; second run changes nothing", () => {
    const dir = mkdtempSync(join(tmpdir(), "codemap-jsonc-rand-"));
    try {
      const path = join(dir, "mcp.json");
      for (let iter = 0; iter < 300; iter++) {
        const rng = mulberry32(0xc0de + iter);
        const pick = <T>(arr: readonly T[]): T =>
          arr[Math.floor(rng() * arr.length)] as T;
        const u = pick(["\t", "  ", "    ", "   "]);
        const eol = pick(["\n", "\r\n"]);
        const mapKey = iter % 3 === 2 ? "servers" : "mcpServers";
        const foreignCount = Math.floor(rng() * 3);
        const blocks: string[][] = [];
        for (let f = 0; f < foreignCount; f++) {
          const lines = foreignBlockLines(`srv${f}`, Math.floor(rng() * 3), u);
          if (rng() < 0.3) lines.unshift(`${u}${u}// note ${iter}-${f}`);
          if (rng() < 0.2) lines.unshift(`${u}${u}/* block ${f} */`);
          if (rng() < 0.35 && lines.length > 2) {
            const at = 1 + Math.floor(rng() * (lines.length - 2));
            lines[at] = `${lines[at]} // tail ${iter}-${f}`;
          }
          blocks.push(lines);
        }
        const hasOurs = rng() < 0.35;
        let oursLines: string[] = [];
        if (hasOurs) {
          oursLines = [
            `${u}${u}"codemap": {`,
            `${u}${u}${u}"command": "npx",`,
            `${u}${u}${u}"args": ["codemap", "mcp", "--watch"]`,
            `${u}${u}}`,
          ];
          blocks.push(oursLines);
        }
        const trailingComma = rng() < 0.3;
        let original: string;
        if (blocks.length === 0) {
          const emptyStyle = rng() < 0.5 ? "{}" : `{${eol}${u}}`;
          original = ["{", `${u}"${mapKey}": ${emptyStyle}`, "}"].join(eol);
        } else {
          const memberLines: string[] = ["{", `${u}"${mapKey}": {`];
          blocks.forEach((block, bi) => {
            block.forEach((line, li) => {
              const isBlockLast = li === block.length - 1;
              const needsComma =
                isBlockLast &&
                (bi < blocks.length - 1 || trailingComma) &&
                !line.includes("// note") &&
                !line.includes("/* block");
              memberLines.push(needsComma ? `${line},` : line);
            });
          });
          if (rng() < 0.4) {
            memberLines.push(`${u}},`);
            memberLines.push(`${u}"custom": {"z": 1}`);
          } else {
            memberLines.push(`${u}}`);
          }
          memberLines.push("}");
          original = memberLines.join(eol);
        }
        if (rng() < 0.5) original += eol;
        if (rng() < 0.15) original = "\uFEFF" + original;

        const parsedBefore = parseTolerant(original) as Record<
          string,
          Record<string, unknown>
        >;
        const foreignBefore = { ...parsedBefore[mapKey] };
        delete foreignBefore.codemap;

        writeFileSync(path, original, "utf-8");
        if (mapKey === "servers") {
          upsertVsCodeMcpFile({
            path,
            label: "mcp.json",
            entry: RANDOM_ENTRY,
            force: false,
            boundaryRoot: dir,
          } as never);
        } else {
          upsertMcpServersFile({
            path,
            label: "mcp.json",
            entry: RANDOM_ENTRY,
            force: false,
            boundaryRoot: dir,
          } as never);
        }
        const after = readFileSync(path, "utf-8");
        const parsedAfter = parseTolerant(after) as Record<
          string,
          Record<string, unknown>
        >;
        const mapAfter = (parsedAfter[mapKey] ?? {}) as Record<string, unknown>;
        expect(mapAfter.codemap).toBeDefined();
        const foreignAfter = { ...mapAfter };
        delete foreignAfter.codemap;
        expect(foreignAfter).toEqual(foreignBefore);

        const oursSet = new Set(oursLines);
        for (const l of oursLines) oursSet.add(`${l},`);
        for (const line of original.split(eol)) {
          if (oursSet.has(line)) continue;
          if (blocks.length === 0 && line.includes(`"${mapKey}"`)) continue;
          const stripped = line.replace(/^\uFEFF/, "");
          if (stripped.trim() === "") continue;
          expect(
            after.includes(stripped) || after.includes(`${stripped},`),
          ).toBe(true);
        }
        if (original.includes("12345678901234567890")) {
          expect(after).toContain("12345678901234567890");
        }
        if (original.includes("1.0")) expect(after).toContain("1.0");
        if (original.includes("// note")) expect(after).toContain("// note");
        if (original.includes("/* block")) expect(after).toContain("/* block");

        if (mapKey === "servers") {
          upsertVsCodeMcpFile({
            path,
            label: "mcp.json",
            entry: RANDOM_ENTRY,
            force: false,
            boundaryRoot: dir,
          } as never);
        } else {
          upsertMcpServersFile({
            path,
            label: "mcp.json",
            entry: RANDOM_ENTRY,
            force: false,
            boundaryRoot: dir,
          } as never);
        }
        expect(readFileSync(path, "utf-8")).toBe(after);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("entryIsCodemapWritten (exact written forms only)", () => {
  const tail = ["mcp", "--watch"];
  const cases: { name: string; entry: unknown; ours: boolean }[] = [
    {
      name: "bare codemap",
      entry: { command: "codemap", args: tail },
      ours: true,
    },
    {
      name: "bare codemap with root pair",
      entry: {
        command: "codemap",
        args: [...tail, "--root", "${workspaceFolder}"],
      },
      ours: true,
    },
    {
      name: "codemap.cmd",
      entry: { command: "codemap.cmd", args: tail },
      ours: true,
    },
    {
      name: "local .bin path",
      entry: { command: "node_modules/.bin/codemap", args: tail },
      ours: false,
    },
    {
      name: "npx codemap",
      entry: { command: "npx", args: ["codemap", ...tail] },
      ours: true,
    },
    {
      name: "npx spec latest",
      entry: {
        command: "npx",
        args: ["@stainless-code/codemap@latest", ...tail],
      },
      ours: true,
    },
    {
      name: "npx spec range",
      entry: {
        command: "npx",
        args: ["@stainless-code/codemap@^1.2.3", ...tail],
      },
      ours: true,
    },
    {
      name: "npx spec @next",
      entry: {
        command: "npx",
        args: ["@stainless-code/codemap@next", ...tail],
      },
      ours: false,
    },
    {
      name: "npx spec bare",
      entry: { command: "npx", args: ["@stainless-code/codemap", ...tail] },
      ours: false,
    },
    {
      name: "bunx codemap",
      entry: { command: "bunx", args: ["codemap", ...tail] },
      ours: true,
    },
    {
      name: "bun x spec",
      entry: {
        command: "bun",
        args: ["x", "@stainless-code/codemap@latest", ...tail],
      },
      ours: true,
    },
    {
      name: "pnpm exec",
      entry: { command: "pnpm", args: ["exec", "codemap", ...tail] },
      ours: true,
    },
    {
      name: "pnpm dlx",
      entry: {
        command: "pnpm",
        args: ["dlx", "@stainless-code/codemap@1.2.3", ...tail],
      },
      ours: true,
    },
    {
      name: "yarn exec",
      entry: { command: "yarn", args: ["exec", "codemap", ...tail] },
      ours: true,
    },
    {
      name: "yarn dlx",
      entry: {
        command: "yarn",
        args: ["dlx", "@stainless-code/codemap@latest", ...tail],
      },
      ours: true,
    },
    {
      name: "amazonq extra keys (non-Amazon host)",
      entry: {
        command: "npx",
        args: ["codemap", ...tail],
        transportType: "stdio",
        disabled: false,
        timeout: 60,
      },
      ours: false,
    },
    {
      name: "vscode type stdio",
      entry: { type: "stdio", command: "npx", args: ["codemap", ...tail] },
      ours: true,
    },
    {
      name: "node script (reported case)",
      entry: { command: "node", args: ["./tools/my-codemap-proxy.js"] },
      ours: false,
    },
    {
      name: "node codemap dist script",
      entry: {
        command: "node",
        args: [
          "/x/node_modules/@stainless-code/codemap/dist/index.js",
          ...tail,
        ],
      },
      ours: false,
    },
    {
      name: "own path command",
      entry: { command: "/opt/my/bin/tool", args: tail },
      ours: false,
    },
    {
      name: "./codemap own script",
      entry: { command: "./codemap", args: tail },
      ours: false,
    },
    {
      name: "extra flag",
      entry: { command: "codemap", args: [...tail, "--bogus"] },
      ours: false,
    },
    {
      name: "missing --watch",
      entry: { command: "codemap", args: ["mcp"] },
      ours: false,
    },
    {
      name: "not mcp",
      entry: { command: "codemap", args: ["serve"] },
      ours: false,
    },
    {
      name: "env present",
      entry: { command: "codemap", args: tail, env: { X: "1" } },
      ours: false,
    },
    {
      name: "unknown key",
      entry: { command: "codemap", args: tail, custom: 1 },
      ours: false,
    },
    {
      name: "npx other package",
      entry: { command: "npx", args: ["other-pkg", ...tail] },
      ours: false,
    },
    {
      name: "root pair with own value",
      entry: { command: "codemap", args: [...tail, "--root", "/mine"] },
      ours: false,
    },
    {
      name: "pnpm exec spec (not written)",
      entry: {
        command: "pnpm",
        args: ["exec", "@stainless-code/codemap@latest", ...tail],
      },
      ours: false,
    },
    { name: "args missing", entry: { command: "codemap" }, ours: false },
    { name: "not an object", entry: "codemap", ours: false },
    {
      name: "type http",
      entry: { type: "http", command: "codemap", args: tail },
      ours: false,
    },
  ];
  for (const c of cases) {
    it(`${c.name} -> ${c.ours ? "ours" : "theirs"}`, () => {
      expect(entryIsCodemapWritten(c.entry)).toBe(c.ours);
    });
  }

  it("amazonQExtras: codemap's own extra values are ours, the user's are not", () => {
    const base = {
      command: "npx",
      args: ["codemap", "mcp", "--watch"],
      transportType: "stdio",
      disabled: false,
      timeout: 60,
    };
    expect(entryIsCodemapWritten(base, { amazonQExtras: true })).toBe(true);
    expect(
      entryIsCodemapWritten(
        { ...base, disabled: true },
        { amazonQExtras: true },
      ),
    ).toBe(false);
    expect(
      entryIsCodemapWritten({ ...base, timeout: 120 }, { amazonQExtras: true }),
    ).toBe(false);
    expect(
      entryIsCodemapWritten(
        { ...base, transportType: "http" },
        { amazonQExtras: true },
      ),
    ).toBe(false);
    expect(
      entryIsCodemapWritten(
        {
          command: "npx",
          args: ["codemap", "mcp", "--watch"],
          disabled: true,
        },
        { amazonQExtras: true },
      ),
    ).toBe(false);
  });

  it("runner paths and tag specs are the user's, kept without force", () => {
    const dir = mkdtempSync(join(tmpdir(), "codemap-jsonc-runners-"));
    try {
      const entries = [
        {
          command: "node",
          args: ["./tools/x.js", "mcp", "--watch"],
        },
        {
          command: "node_modules/.bin/codemap",
          args: ["mcp", "--watch"],
        },
        {
          command: "npx",
          args: ["@stainless-code/codemap", "mcp", "--watch"],
        },
      ];
      for (const entry of entries) {
        const path = join(dir, "mcp.json");
        const original = JSON.stringify({ mcpServers: { codemap: entry } });
        writeFileSync(path, original, "utf-8");
        const kept = upsertMcpServersFile({
          path,
          label: "mcp.json",
          entry: { command: "npx", args: ["codemap", "mcp", "--watch"] },
          force: false,
          boundaryRoot: dir,
        });
        expect(kept).toBe("kept-foreign");
        expect(readFileSync(path, "utf-8")).toBe(original);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a node-script entry is kept without force and replaced with force (library)", () => {
    const dir = mkdtempSync(join(tmpdir(), "codemap-jsonc-node-"));
    try {
      const path = join(dir, "mcp.json");
      const original =
        '{\n  "mcpServers": {\n    "codemap": { "command": "node", "args": ["./tools/my-codemap-proxy.js"] }\n  }\n}\n';
      writeFileSync(path, original, "utf-8");
      const kept = upsertMcpServersFile({
        path,
        label: "mcp.json",
        entry: { command: "npx", args: ["codemap", "mcp", "--watch"] },
        force: false,
        boundaryRoot: dir,
      });
      expect(kept).toBe("kept-foreign");
      expect(readFileSync(path, "utf-8")).toBe(original);
      const replaced = upsertMcpServersFile({
        path,
        label: "mcp.json",
        entry: { command: "npx", args: ["codemap", "mcp", "--watch"] },
        force: true,
        boundaryRoot: dir,
      });
      expect(replaced).toBe("wrote");
      expect(readFileSync(path, "utf-8")).not.toContain("my-codemap-proxy");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("duplicate members and indent detection", () => {
  it("the last duplicate member wins, as in JSON.parse", () => {
    expect(setObjectMember('{\n  "a": 1,\n  "a": 2\n}', ["a"], 3)).toBe(
      '{\n  "a": 1,\n  "a": 3\n}',
    );
  });

  it("a block comment opening line does not set the indent unit", () => {
    expect(detectJsonIndentUnit('{\n        /* c */\n  "a": 1\n}')).toBe("  ");
  });
});

describe("insert keeps a same-line trailing comment with its member", () => {
  const entry = { command: "codemap", args: ["mcp", "--watch"] };
  const renderedMember =
    '    "codemap": {\n      "command": "codemap",\n      "args": [\n        "mcp",\n        "--watch"\n      ]\n    }';

  it("comma before a line comment", () => {
    const input =
      '{\n  "mcpServers": {\n    "other": {"command": "x"}, // keep\n  }\n}\n';
    expect(setObjectMember(input, ["mcpServers", "codemap"], entry)).toBe(
      `{\n  "mcpServers": {\n    "other": {"command": "x"}, // keep\n${renderedMember}\n  }\n}\n`,
    );
  });

  it("no comma before a line comment", () => {
    const input =
      '{\n  "mcpServers": {\n    "other": {"command": "x"} // keep\n  }\n}\n';
    expect(setObjectMember(input, ["mcpServers", "codemap"], entry)).toBe(
      `{\n  "mcpServers": {\n    "other": {"command": "x"}, // keep\n${renderedMember}\n  }\n}\n`,
    );
  });

  it("comma before a block comment", () => {
    const input =
      '{\n  "mcpServers": {\n    "other": {"command": "x"}, /* keep */\n  }\n}\n';
    expect(setObjectMember(input, ["mcpServers", "codemap"], entry)).toBe(
      `{\n  "mcpServers": {\n    "other": {"command": "x"}, /* keep */\n${renderedMember}\n  }\n}\n`,
    );
  });

  it("no comma before a block comment", () => {
    const input =
      '{\n  "mcpServers": {\n    "other": {"command": "x"} /* keep */\n  }\n}\n';
    expect(setObjectMember(input, ["mcpServers", "codemap"], entry)).toBe(
      `{\n  "mcpServers": {\n    "other": {"command": "x"}, /* keep */\n${renderedMember}\n  }\n}\n`,
    );
  });

  it("array: comma before a line comment", () => {
    const input =
      '{\n  "permissions": {\n    "allow": [\n      "x", // keep\n    ]\n  }\n}\n';
    expect(
      appendToStringArray(input, ["permissions", "allow"], "mcp__codemap__*"),
    ).toBe(
      '{\n  "permissions": {\n    "allow": [\n      "x", // keep\n      "mcp__codemap__*"\n    ]\n  }\n}\n',
    );
  });

  it("array: no comma before a line comment", () => {
    const input =
      '{\n  "permissions": {\n    "allow": [\n      "x" // keep\n    ]\n  }\n}\n';
    expect(
      appendToStringArray(input, ["permissions", "allow"], "mcp__codemap__*"),
    ).toBe(
      '{\n  "permissions": {\n    "allow": [\n      "x", // keep\n      "mcp__codemap__*"\n    ]\n  }\n}\n',
    );
  });

  it("array: block comment without comma", () => {
    const input =
      '{\n  "permissions": {\n    "allow": [\n      "x" /* keep */\n    ]\n  }\n}\n';
    expect(
      appendToStringArray(input, ["permissions", "allow"], "mcp__codemap__*"),
    ).toBe(
      '{\n  "permissions": {\n    "allow": [\n      "x", /* keep */\n      "mcp__codemap__*"\n    ]\n  }\n}\n',
    );
  });

  it("CRLF: no comma before a same-line comment", () => {
    const input =
      '{\r\n  "mcpServers": {\r\n    "other": {"command": "x"} // keep\r\n  }\r\n}\r\n';
    const out = setObjectMember(input, ["mcpServers", "codemap"], entry);
    expect(out).not.toContain("\r\r\n");
    expect(out).not.toMatch(/[^\r]\n/);
    expect(out).toContain('"other": {"command": "x"}, // keep\r\n');
    expect(out).toContain('"codemap": {');
  });

  it("CRLF array: no comma before a same-line comment", () => {
    const input =
      '{\r\n  "permissions": {\r\n    "allow": [\r\n      "x" // keep\r\n    ]\r\n  }\r\n}\r\n';
    const out = appendToStringArray(
      input,
      ["permissions", "allow"],
      "mcp__codemap__*",
    );
    expect(out).not.toContain("\r\r\n");
    expect(out).not.toMatch(/[^\r]\n/);
    expect(out).toContain('"x", // keep\r\n');
  });

  it("empty multi-line allow array keeps its comment and indent", () => {
    const input =
      '{\n  "permissions": {\n    "allow": [\n      // disabled for now\n    ]\n  }\n}\n';
    expect(
      appendToStringArray(input, ["permissions", "allow"], "mcp__codemap__*"),
    ).toBe(
      '{\n  "permissions": {\n    "allow": [\n      // disabled for now\n      "mcp__codemap__*"\n    ]\n  }\n}\n',
    );
  });

  it("empty object with line breaks keeps the whitespace that is there", () => {
    const input = '{"mcpServers":{\n\n}}';
    const out = setObjectMember(input, ["mcpServers", "codemap"], entry);
    expect(out.startsWith('{"mcpServers":{\n\n')).toBe(true);
    expect(out).toContain('"codemap": {');
    expect(out.endsWith("}}")).toBe(true);
    const parsed = JSON.parse(out) as {
      mcpServers: Record<string, unknown>;
    };
    expect(parsed.mcpServers.codemap).toBeDefined();
  });

  it("empty object keeps a comment line inside it", () => {
    const input = '{\n  "mcpServers": {\n    // servers go here\n  }\n}\n';
    const out = setObjectMember(input, ["mcpServers", "codemap"], entry);
    expect(out).toContain("// servers go here\n");
    expect(out).toContain('"codemap": {');
  });

  it("empty multi-line allow array written at element indent", () => {
    const input = '{\n  "permissions": {\n    "allow": [\n      ]\n  }\n}\n';
    expect(
      appendToStringArray(input, ["permissions", "allow"], "mcp__codemap__*"),
    ).toBe(
      '{\n  "permissions": {\n    "allow": [\n      "mcp__codemap__*"\n    ]\n  }\n}\n',
    );
  });
});
