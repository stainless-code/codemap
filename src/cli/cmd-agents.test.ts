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

  it("parses --agent aliases and --write", () => {
    const r = parseAgentsInitRest([
      "--agent",
      "vscode,cursor",
      "--mcp",
      "--write",
    ]);
    expect(r.kind).toBe("run");
    if (r.kind !== "run") return;
    expect(r.agents).toEqual(["copilot", "cursor"]);
    expect(r.mcp).toBe(true);
    expect(r.write).toBe(true);
  });

  it("--write alone implies --mcp", () => {
    const r = parseAgentsInitRest(["--write"]);
    expect(r.kind).toBe("run");
    if (r.kind !== "run") return;
    expect(r.mcp).toBe(true);
    expect(r.write).toBe(true);
  });

  it("parses --dir and rejects it without a value", () => {
    const ok = parseAgentsInitRest(["--dir", "sub"]);
    expect(ok.kind).toBe("run");
    if (ok.kind === "run") expect(ok.dir).toBe("sub");
    expect(parseAgentsInitRest(["--dir"]).kind).toBe("error");
  });

  it("rejects conflicting scope selectors", () => {
    expect(parseAgentsInitRest(["--all", "--agent", "cursor"]).kind).toBe(
      "error",
    );
    expect(parseAgentsInitRest(["--detect", "--targets", "cursor"]).kind).toBe(
      "error",
    );
    expect(parseAgentsInitRest(["--list", "--check"]).kind).toBe("error");
    expect(parseAgentsInitRest(["--json"]).kind).toBe("error");
    expect(parseAgentsInitRest(["--uninstall", "--mcp"]).kind).toBe("error");
    expect(parseAgentsInitRest(["--uninstall", "--list"]).kind).toBe("error");
  });

  it("rejects unknown --agent ids with the valid list", () => {
    const r = parseAgentsInitRest(["--agent", "nope"]);
    expect(r.kind).toBe("error");
    if (r.kind === "error") {
      expect(r.message).toContain("vscode");
      expect(r.message).toContain("cursor");
    }
  });
});
