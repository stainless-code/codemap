import { describe, expect, it } from "bun:test";

import {
  formatAgentsInitAgentIdsForError,
  formatAgentsInitTargetIdsForError,
  parseAgentsInitAgents,
  parseAgentsInitTargets,
} from "./agents-init-targets";

describe("parseAgentsInitTargets", () => {
  it("parses comma-separated and repeated segments", () => {
    expect(parseAgentsInitTargets(["cursor,copilot", "cursor"])).toEqual([
      "cursor",
      "copilot",
    ]);
  });

  it("rejects unknown ids with valid list", () => {
    expect(() => parseAgentsInitTargets(["nope"])).toThrow(
      /unknown integration/,
    );
    expect(() => parseAgentsInitTargets(["nope"])).toThrow(
      formatAgentsInitTargetIdsForError(),
    );
  });

  it("rejects empty segments", () => {
    expect(() => parseAgentsInitTargets([","])).toThrow(
      /requires at least one integration id/,
    );
  });
});

describe("parseAgentsInitAgents", () => {
  it("accepts ids plus vscode/claude-code/gemini aliases, deduped", () => {
    expect(
      parseAgentsInitAgents([
        "vscode,cursor",
        "claude-code",
        "gemini",
        "copilot",
      ]),
    ).toEqual(["copilot", "cursor", "claude-md", "gemini-md"]);
  });

  it("rejects unknown ids including constructor, listing valid ones", () => {
    for (const bad of ["constructor", "nope"]) {
      expect(() => parseAgentsInitAgents([bad])).toThrow(/unknown agent/);
      expect(() => parseAgentsInitAgents([bad])).toThrow(
        formatAgentsInitAgentIdsForError(),
      );
    }
  });

  it("rejects empty segments", () => {
    expect(() => parseAgentsInitAgents([""])).toThrow(
      /requires at least one agent id/,
    );
  });
});
