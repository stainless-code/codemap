import { describe, expect, it } from "bun:test";

import { parseAgentsInitRest } from "./cmd-agents";

describe("parseAgentsInitRest", () => {
  it("parses flags and targets", () => {
    const r = parseAgentsInitRest([
      "--force",
      "--targets",
      "cursor,copilot",
      "--mcp",
    ]);
    expect(r.kind).toBe("run");
    if (r.kind !== "run") return;
    expect(r.force).toBe(true);
    expect(r.targets).toEqual(["cursor", "copilot"]);
    expect(r.mcp).toBe(true);
  });

  it("rejects --targets with empty value", () => {
    const r = parseAgentsInitRest(["--targets"]);
    expect(r.kind).toBe("error");
    if (r.kind === "error") {
      expect(r.message).toContain("--targets requires a value");
    }
  });

  it("rejects --targets= with empty string", () => {
    const r = parseAgentsInitRest(["--targets="]);
    expect(r.kind).toBe("error");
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
    expect(r.agents).toEqual(["copilot", "cursor", "gemini-md"]);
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

  it("--link-mode error names --agent when --agent was typed", () => {
    const r = parseAgentsInitRest([
      "--agent",
      "claude-code",
      "--link-mode",
      "copy",
    ]);
    expect(r.kind).toBe("error");
    if (r.kind === "error") {
      expect(r.message).toContain("--agent (claude-md)");
      expect(r.message).not.toContain("--targets (");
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

  it("refuses --all with --agent or --targets", () => {
    expect(parseAgentsInitRest(["--all", "--agent", "cursor"]).kind).toBe(
      "error",
    );
    expect(parseAgentsInitRest(["--all", "--targets", "cursor"]).kind).toBe(
      "error",
    );
  });

  it("parses --uninstall and refuses it with install-only flags", () => {
    const r = parseAgentsInitRest(["--uninstall", "--agent", "cursor"]);
    expect(r.kind).toBe("run");
    if (r.kind === "run") expect(r.uninstall).toBe(true);

    for (const args of [
      ["--uninstall", "--force"],
      ["--uninstall", "--mcp"],
      ["--uninstall", "--write"],
      ["--uninstall", "--interactive"],
      ["--uninstall", "--git-hooks"],
      ["--uninstall", "--no-git-hooks"],
      ["--uninstall", "--link-mode", "copy"],
      ["--uninstall", "--agent", "cursor", "--link-mode", "copy"],
      ["--uninstall", "--detect"],
    ]) {
      const refused = parseAgentsInitRest(args);
      expect(refused.kind).toBe("error");
      if (refused.kind === "error") {
        expect(refused.message).toContain("--uninstall cannot be combined");
      }
    }
  });

  it("parses --detect and refuses it with --agent, --targets, --all and --interactive", () => {
    const r = parseAgentsInitRest(["--detect", "--mcp"]);
    expect(r.kind).toBe("run");
    if (r.kind === "run") expect(r.detect).toBe(true);

    for (const args of [
      ["--detect", "--agent", "cursor"],
      ["--detect", "--targets", "cursor"],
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
