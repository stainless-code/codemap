import { describe, expect, it } from "bun:test";

import { parseAgentsInitRest } from "./cmd-agents";

describe("parseAgentsInitRest", () => {
  it("parses flags and targets", () => {
    const r = parseAgentsInitRest([
      "--force",
      "--agent",
      "cursor,copilot",
      "--mcp",
    ]);
    expect(r.kind).toBe("run");
    if (r.kind !== "run") return;
    expect(r.force).toBe(true);
    expect(r.targets).toEqual(["cursor", "copilot"]);
    expect(r.mcp).toBe(true);
  });

  it("rejects --agent without an id", () => {
    for (const args of [["--agent"], ["--agent="]]) {
      const r = parseAgentsInitRest(args);
      expect(r.kind).toBe("error");
      if (r.kind === "error") expect(r.message).toContain("--agent requires");
    }
  });

  it("says that --agent replaces --targets", () => {
    for (const args of [["--targets", "cursor"], ["--targets=cursor"]]) {
      expect(parseAgentsInitRest(args)).toEqual({
        kind: "error",
        message:
          "codemap: --targets was removed. Use --agent, with the same ids.",
      });
    }
  });

  it("parses --agent aliases, --dir, --all and --write", () => {
    const r = parseAgentsInitRest([
      "--agent",
      "vscode,cursor",
      "--agent=gemini",
      "--dir",
      "sub",
      "--write",
    ]);
    expect(r.kind).toBe("run");
    if (r.kind !== "run") return;
    expect(r.targets).toEqual(["copilot", "cursor", "gemini-md"]);
    expect(r.dir).toBe("sub");
    expect(r.write).toBe(true);
    expect(r.mcp).toBe(true);
    expect(r.all).toBe(false);

    const all = parseAgentsInitRest(["--all"]);
    expect(all.kind).toBe("run");
    if (all.kind === "run") expect(all.all).toBe(true);
  });

  it("refuses --interactive --mcp and --interactive --write, naming the typed flag", () => {
    const mcpOnly = parseAgentsInitRest(["--interactive", "--mcp"]);
    expect(mcpOnly.kind).toBe("error");
    if (mcpOnly.kind === "error")
      expect(mcpOnly.message).toContain("--mcp cannot be combined");

    const writeOnly = parseAgentsInitRest(["--interactive", "--write"]);
    expect(writeOnly.kind).toBe("error");
    if (writeOnly.kind === "error")
      expect(writeOnly.message).toContain("--write cannot be combined");
  });

  it("refuses --dir with an empty value in both forms", () => {
    for (const args of [["--dir", ""], ["--dir="]]) {
      const r = parseAgentsInitRest(args);
      expect(r.kind).toBe("error");
      if (r.kind === "error")
        expect(r.message).toContain("--dir requires a value");
    }
  });

  it("refuses --link-mode for a target without rule files", () => {
    const r = parseAgentsInitRest([
      "--agent",
      "claude-code",
      "--link-mode",
      "copy",
    ]);
    expect(r.kind).toBe("error");
    if (r.kind === "error") {
      expect(r.message).toContain("--link-mode has no effect on claude-md");
    }
  });

  it("parses --mcp-invocation global/auto in both forms and rejects other values", () => {
    for (const args of [
      ["--mcp-invocation", "global"],
      ["--mcp-invocation=global"],
      ["--mcp-invocation", "auto"],
      ["--mcp-invocation=auto"],
    ]) {
      const r = parseAgentsInitRest(args);
      expect(r.kind, JSON.stringify(args)).toBe("run");
      if (r.kind === "run") {
        expect(r.mcpInvocation as string | undefined).toBe(
          args.at(-1)?.split("=").at(-1),
        );
        expect(r.mcp).toBe(true);
        expect(r.write).toBe(false);
      }
    }
    const bad = parseAgentsInitRest(["--mcp-invocation", "bogus"]);
    expect(bad.kind).toBe("error");
    if (bad.kind === "error") {
      expect(bad.message).toContain("--mcp-invocation");
      expect(bad.message).toContain("global");
      expect(bad.message).toContain("auto");
    }
    const missing = parseAgentsInitRest(["--mcp-invocation"]);
    expect(missing.kind).toBe("error");
  });

  it("refuses --all with --agent", () => {
    expect(parseAgentsInitRest(["--all", "--agent", "cursor"]).kind).toBe(
      "error",
    );
  });

  it("parses --detect and refuses it with --agent, --all and --interactive", () => {
    const r = parseAgentsInitRest(["--detect", "--mcp"]);
    expect(r.kind).toBe("run");
    if (r.kind === "run") expect(r.detect).toBe(true);

    for (const args of [
      ["--detect", "--agent", "cursor"],
      ["--detect", "--all"],
      ["--detect", "--interactive"],
    ]) {
      const refused = parseAgentsInitRest(args);
      expect(refused.kind).toBe("error");
      if (refused.kind === "error") {
        expect(refused.message).toContain("--detect cannot be combined");
      }
    }
  });

  it("rejects unknown --agent ids listing valid ones", () => {
    const r = parseAgentsInitRest(["--agent", "constructor"]);
    expect(r.kind).toBe("error");
    if (r.kind === "error") {
      expect(r.message).toContain("unknown agent");
      expect(r.message).toContain("vscode");
    }
  });
});
