import { describe, expect, it } from "bun:test";

import { parseAgentsInitTargets } from "./agents-init-targets";

describe("parseAgentsInitTargets", () => {
  it("accepts ids and the names of the tools, each target once", () => {
    expect(
      parseAgentsInitTargets([
        "vscode,cursor",
        "claude-code",
        "gemini",
        "copilot",
      ]),
    ).toEqual(["copilot", "cursor", "claude-md", "gemini-md"]);
  });

  it("rejects an unknown id and lists the valid ones", () => {
    for (const unknown of ["constructor", "amazon-q"]) {
      expect(() => parseAgentsInitTargets([unknown])).toThrow(
        `codemap: unknown agent "${unknown}". Valid ids: cursor, claude-md, copilot, windsurf, continue, cline, agents-md, gemini-md, vscode, claude-code, gemini`,
      );
    }
  });

  it("rejects an empty id", () => {
    for (const raw of ["", ",", "cursor,"]) {
      expect(() => parseAgentsInitTargets([raw])).toThrow(
        "codemap: --agent requires at least one agent id",
      );
    }
  });
});
