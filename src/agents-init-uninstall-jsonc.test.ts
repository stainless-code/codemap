import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { upsertMcpServersFile } from "./agents-init-mcp";
import type { McpServerEntry } from "./agents-init-mcp";
import { runAgentsInitUninstall } from "./agents-init-uninstall";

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
    dir: mkdtempSync(join(tmpdir(), "codemap-ujc-proj-")),
    home: mkdtempSync(join(tmpdir(), "codemap-ujc-home-")),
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

/** Test-local tolerant parse (independent strip, then JSON.parse). */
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

const SETTINGS_BASE = '{\n  "model": "x"\n}\n';

interface RoundTripCase {
  name: string;
  mcpJson: string;
  /** Expected .mcp.json bytes after uninstall; null means file deleted. */
  expectedMcpJson: string | null;
  settingsJson?: string;
  expectedSettingsJson?: string;
}

const CASES: RoundTripCase[] = [
  {
    name: "tabs and CRLF",
    mcpJson:
      '{\r\n\t"mcpServers": {\r\n\t\t"other": {\r\n\t\t\t"command": "other-server",\r\n\t\t\t"big": 12345678901234567890\r\n\t\t}\r\n\t}\r\n}\r\n',
    expectedMcpJson:
      '{\r\n\t"mcpServers": {\r\n\t\t"other": {\r\n\t\t\t"command": "other-server",\r\n\t\t\t"big": 12345678901234567890\r\n\t\t}\r\n\t}\r\n}\r\n',
    settingsJson:
      '{\n\t"model": "x",\n\t"permissions": {\n\t\t"allow": ["Bash(ls)"]\n\t}\n}\n',
    expectedSettingsJson:
      '{\n\t"model": "x",\n\t"permissions": {\n\t\t"allow": ["Bash(ls)"]\n\t}\n}\n',
  },
  {
    name: "two-space LF",
    mcpJson:
      '{\n  "mcpServers": {\n    "other": {\n      "command": "x"\n    }\n  }\n}\n',
    expectedMcpJson:
      '{\n  "mcpServers": {\n    "other": {\n      "command": "x"\n    }\n  }\n}\n',
  },
  {
    name: "four-space indent",
    mcpJson:
      '{\n    "mcpServers": {\n        "other": {\n            "command": "x"\n        }\n    }\n}\n',
    expectedMcpJson:
      '{\n    "mcpServers": {\n        "other": {\n            "command": "x"\n        }\n    }\n}\n',
  },
  {
    name: "one-line file",
    mcpJson: '{"mcpServers": {"other": {"command": "x", "args": ["a"]}}}\n',
    expectedMcpJson:
      '{"mcpServers": {"other": {"command": "x", "args": ["a"]}}}\n',
  },
  {
    name: "comments everywhere and trailing commas elsewhere",
    mcpJson:
      '{\n  // top comment\n  "mcpServers": {\n    // servers below\n    "other": {\n      "command": "x", /* inline */\n      "args": ["a",],\n    },\n    "second": {"command": "y"}\n  }\n}\n',
    expectedMcpJson:
      '{\n  // top comment\n  "mcpServers": {\n    // servers below\n    "other": {\n      "command": "x", /* inline */\n      "args": ["a",],\n    },\n    "second": {"command": "y"}\n  }\n}\n',
  },
  {
    name: "BOM and CRLF",
    mcpJson:
      '\uFEFF{\r\n  "mcpServers": {\r\n    "other": {"command": "x"}\r\n  }\r\n}\r\n',
    expectedMcpJson:
      '\uFEFF{\r\n  "mcpServers": {\r\n    "other": {"command": "x"}\r\n  }\r\n}\r\n',
  },
  {
    name: "mcpServers missing before",
    mcpJson: '{\n  "editor": "cursor"\n}\n',
    expectedMcpJson: '{\n  "editor": "cursor"\n}\n',
  },
  {
    name: "whole file is an empty object (file is deleted, decided limit)",
    mcpJson: "{}\n",
    expectedMcpJson: null,
  },
  {
    name: "comment on the codemap line goes with it, other comment stays",
    mcpJson:
      '{\n  "mcpServers": {\n    "other": {"command": "x"} // keep me\n  }\n}\n',
    expectedMcpJson:
      '{\n  "mcpServers": {\n    "other": {"command": "x"} // keep me\n  }\n}\n',
  },
  {
    name: "documented comma limit: trailing comma before the comment is dropped",
    mcpJson:
      '{\n  "mcpServers": {\n    "other": {"command": "x"}, // keep me\n  }\n}\n',
    expectedMcpJson:
      '{\n  "mcpServers": {\n    "other": {"command": "x"} // keep me\n  }\n}\n',
  },
];

describe("agents init install/uninstall JSONC round trip (real CLI)", () => {
  for (const c of CASES) {
    it(c.name, () => {
      const { dir, home } = makeProject();
      try {
        writeProjectFile(dir, ".mcp.json", c.mcpJson);
        writeProjectFile(
          dir,
          ".claude/settings.json",
          c.settingsJson ?? SETTINGS_BASE,
        );
        for (let round = 0; round < 2; round++) {
          const first = runCli(dir, home, [
            "--agent",
            "claude-code",
            "--mcp",
            "--write",
          ]);
          expect(first.status, first.stderr).toBe(0);
          const second = runCli(dir, home, [
            "--agent",
            "claude-code",
            "--mcp",
            "--write",
          ]);
          expect(second.status, second.stderr).toBe(0);
          const removed = runCli(dir, home, [
            "--agent",
            "claude-code",
            "--uninstall",
          ]);
          expect(removed.status, removed.stderr).toBe(0);
          if (c.expectedMcpJson === null) {
            expect(existsSync(join(dir, ".mcp.json"))).toBe(false);
          } else {
            expect(readProjectFile(dir, ".mcp.json")).toBe(c.expectedMcpJson);
          }
          expect(readProjectFile(dir, ".claude/settings.json")).toBe(
            c.expectedSettingsJson ?? SETTINGS_BASE,
          );
          if (c.expectedMcpJson !== null) {
            writeProjectFile(dir, ".mcp.json", c.expectedMcpJson);
          }
        }
      } finally {
        cleanup(dir, home);
      }
    });
  }

  it("VS Code servers file round-trips with comments", () => {
    const { dir, home } = makeProject();
    try {
      const original =
        '{\n  // vscode servers\n  "servers": {\n    "other": {"command": "x",},\n  }\n}\n';
      writeProjectFile(dir, ".vscode/mcp.json", original);
      const first = runCli(dir, home, [
        "--agent",
        "vscode",
        "--mcp",
        "--write",
      ]);
      expect(first.status, first.stderr).toBe(0);
      const removed = runCli(dir, home, ["--agent", "vscode", "--uninstall"]);
      expect(removed.status, removed.stderr).toBe(0);
      // One documented exception to byte-exact round trip: the file's
      // trailing comma after "other" is indistinguishable after install
      // from a separator comma install added, so removal drops it (the
      // result is valid strict JSON either way).
      expect(readProjectFile(dir, ".vscode/mcp.json")).toBe(
        original.replace(
          '"other": {"command": "x",},',
          '"other": {"command": "x",}',
        ),
      );
    } finally {
      cleanup(dir, home);
    }
  });

  it("unparseable JSONC is named, untouched, exit 1 (no more silent skip)", () => {
    const { dir, home } = makeProject();
    try {
      const broken = '{ "mcpServers": { "codemap": ] }\n';
      writeProjectFile(dir, ".mcp.json", broken);
      const r = runCli(dir, home, ["--agent", "claude-code", "--uninstall"]);
      expect(r.status).toBe(1);
      expect(r.stdout + r.stderr).toContain(".mcp.json");
      expect(readProjectFile(dir, ".mcp.json")).toBe(broken);
    } finally {
      cleanup(dir, home);
    }
  });
});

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

const ROUNDTRIP_ENTRY: McpServerEntry = {
  command: "npx",
  args: ["codemap", "mcp", "--watch"],
};

describe("init/uninstall round trip over 300 seeded JSONC files (library)", () => {
  it("foreign bytes survive both cycles; second cycle byte-identical to first", () => {
    const dir = mkdtempSync(join(tmpdir(), "codemap-ujc-rand-"));
    const home = mkdtempSync(join(tmpdir(), "codemap-ujc-rand-home-"));
    try {
      const path = join(dir, ".mcp.json");
      for (let iter = 0; iter < 300; iter++) {
        const rng = mulberry32(0xbeef + iter);
        const pick = <T>(arr: readonly T[]): T =>
          arr[Math.floor(rng() * arr.length)] as T;
        const u = pick(["\t", "  ", "    ", "   "]);
        const eol = pick(["\n", "\r\n"]);
        const blocks: string[][] = [];
        const foreignCount = Math.floor(rng() * 3);
        for (let f = 0; f < foreignCount; f++) {
          const lines = foreignBlockLines(`srv${f}`, Math.floor(rng() * 3), u);
          if (rng() < 0.3) lines.unshift(`${u}${u}// note ${iter}-${f}`);
          if (rng() < 0.2) lines.unshift(`${u}${u}/* block ${f} */`);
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
        let emptyMapLine = false;
        if (blocks.length === 0) {
          const emptyStyle = rng() < 0.5 ? "{}" : `{${eol}${u}}`;
          original = ["{", `${u}"mcpServers": ${emptyStyle}`, "}"].join(eol);
          emptyMapLine = true;
        } else {
          const memberLines: string[] = ["{", `${u}"mcpServers": {`];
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
        const foreignBefore = { ...(parsedBefore.mcpServers ?? {}) };
        delete foreignBefore.codemap;

        const cycle = (): string => {
          writeFileSync(path, original, "utf-8");
          const up = upsertMcpServersFile({
            path,
            label: ".mcp.json (Claude Code)",
            entry: ROUNDTRIP_ENTRY,
            force: false,
            boundaryRoot: dir,
          });
          expect(up).not.toBe("kept-foreign");
          const ok = runAgentsInitUninstall({
            projectRoot: dir,
            homeDir: home,
            agents: ["claude-md"],
          });
          expect(ok).toBe(true);
          // Files left with nothing but an empty object are deleted.
          return existsSync(path) ? readFileSync(path, "utf-8") : "<deleted>";
        };

        const first = cycle();
        const second = cycle();
        expect(second).toBe(first);
        if (first === "<deleted>") {
          expect(Object.keys(foreignBefore).length).toBe(0);
          continue;
        }

        const parsedAfter = parseTolerant(first) as Record<
          string,
          Record<string, unknown>
        >;
        const foreignAfter = { ...(parsedAfter.mcpServers ?? {}) };
        delete foreignAfter.codemap;
        expect(foreignAfter).toEqual(foreignBefore);

        const oursSet = new Set<string>(oursLines);
        for (const l of oursLines) oursSet.add(`${l},`);
        // A map that held only codemap's entry is dropped with it (codemap
        // cannot tell it from a map it created), so its open/close lines
        // legitimately disappear with the entry.
        const foreignEmpty = Object.keys(foreignBefore).length === 0;
        for (const line of original.split(eol)) {
          if (oursSet.has(line)) continue;
          if (emptyMapLine && line.includes('"mcpServers"')) continue;
          if (foreignEmpty && line.includes('"mcpServers"')) continue;
          if (foreignEmpty && (line === `${u}}` || line === `${u}},`)) {
            continue;
          }
          const stripped = line.replace(/^\uFEFF/, "");
          if (stripped.trim() === "") continue;
          // Documented limit: a trailing comma after the member before the
          // codemap entry is dropped with the separator comma.
          const withoutComma = stripped.endsWith(",")
            ? stripped.slice(0, -1)
            : stripped;
          expect(
            first.includes(stripped) || first.includes(withoutComma),
            `iter ${iter} line ${JSON.stringify(stripped)}`,
          ).toBe(true);
        }
        if (original.includes("12345678901234567890")) {
          expect(first).toContain("12345678901234567890");
        }
        if (original.includes("// note")) expect(first).toContain("// note");
        if (original.includes("/* block")) expect(first).toContain("/* block");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });
});
